/**
 * Holder module tests, entirely offline.
 *
 * The scenario below is a miniature of the thing the module exists to catch: a token that
 * looks like eight holders and is really three entities. It is small enough that every
 * expected number in the assertions can be recomputed by hand from the log list.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEvmAdapter } from '../src/adapters/evm.mjs';
import { checkHolders } from '../src/holders/index.mjs';
import { venuesFor } from '../src/liquidity/venues.mjs';
import { fakeFetch, deadNodeFetch, transferLog } from './fixtures/fake-chain.mjs';

const E18 = 10n ** 18n;
const bsc = venuesFor('bsc');
const PANCAKE = bsc.factories[0].address;
const WBNB = bsc.quotes[0].address;

const TOKEN = '0x1111111111111111111111111111111111111111';
const PAIR = '0x2222222222222222222222222222222222222222';
const DEPLOYER = '0xdddddddddddddddddddddddddddddddddddddddd';
const FUNDER = '0xffff000000000000000000000000000000000001';
const WHALE = '0xaaaa000000000000000000000000000000000001';
const ZERO = '0x0000000000000000000000000000000000000000';
const sybil = (i) => `0x5000000000000000000000000000000000000${i.toString().padStart(3, '0')}`;

/**
 * Ledger, in order:
 *   b1  mint 1000 -> DEPLOYER
 *   b2  DEPLOYER -> PAIR      500   (AMM pair: infrastructure, not a holder)
 *   b3  DEPLOYER -> FUNDER    300
 *   b4..b8 FUNDER -> sybil1..5 50 each   (250 distributed, FUNDER keeps 50)
 *   b9  DEPLOYER -> WHALE     100
 * Final balances: DEPLOYER 100, PAIR 500, FUNDER 50, sybil x5 50, WHALE 100. Sum = 1000.
 */
function ledger() {
  const logs = [
    transferLog({ token: TOKEN, from: ZERO, to: DEPLOYER, value: 1000n * E18, blockNumber: 1, txHash: '0xmint' }),
    transferLog({ token: TOKEN, from: DEPLOYER, to: PAIR, value: 500n * E18, blockNumber: 2, txHash: '0xlp' }),
    transferLog({ token: TOKEN, from: DEPLOYER, to: FUNDER, value: 300n * E18, blockNumber: 3, txHash: '0xseed' }),
  ];
  for (let i = 1; i <= 5; i++) {
    logs.push(transferLog({ token: TOKEN, from: FUNDER, to: sybil(i), value: 50n * E18, blockNumber: 3 + i, txHash: `0xsybil${i}` }));
  }
  logs.push(transferLog({ token: TOKEN, from: DEPLOYER, to: WHALE, value: 100n * E18, blockNumber: 9, txHash: '0xwhale' }));
  return logs;
}

function chain(extra = {}) {
  return {
    blockNumber: 500n,
    logs: ledger(),
    contracts: {
      [TOKEN]: { decimals: 18, totalSupply: 1000n * E18, balances: {} },
      [PANCAKE]: { pairs: { [`${TOKEN}/${WBNB}`]: PAIR } },
      [bsc.v3Factories[0].address]: { pools: {} },
      [bsc.v3Factories[1].address]: { pools: {} },
      [PAIR]: { token0: TOKEN, reserves: [500n * E18, 10n * E18], totalSupply: E18, balances: {} },
    },
    ...extra,
  };
}

const adapterFor = (state) => createEvmAdapter({ chain: 'bsc', url: 'http://fake', fetchImpl: fakeFetch(state), retries: 0 });

test('a full replay that reconciles with totalSupply yields a sourced holder list', async () => {
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(chain()), topN: 3, chunkBlocks: 100n });

  assert.equal(r.scan.known, true);
  assert.equal(r.scan.value.transfersFound, 9);
  assert.equal(r.scan.value.claimsFullHistory, true);
  // The AMM pair was discovered and excluded from the ranking rather than crowned top holder.
  assert.ok(r.scan.value.infrastructureExcluded.includes(PAIR));

  assert.equal(r.holderCount.known, true);
  assert.equal(r.holderCount.value, 8); // deployer + funder + 5 sybils + whale
  assert.equal(r.topHolders.known, true);
  assert.equal(r.topHolders.value[0].balanceRaw, (100n * E18).toString());
  assert.equal(r.topHolders.value[0].shareOfSupply, 0.1);
  assert.equal(r.concentration.value.topNShareOfSupply, 0.25); // 100 + 100 + 50 of 1000
  assert.match(r.topHolders.note, /equals totalSupply\(\) exactly/);
});

test('funding clustering turns eight holders into three entities, with evidence', async () => {
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(chain()), topN: 3, chunkBlocks: 100n });

  const clusters = r.fundingClusters.value.clusters;
  const sybilCluster = clusters.find((c) => c.funder === FUNDER);
  assert.equal(sybilCluster.memberCount, 5);
  // Evidence travels with the claim: a reader can open these transactions.
  assert.equal(sybilCluster.members[0].txHash, '0xsybil1');

  // DEPLOYER funded FUNDER and WHALE, so those two are a second (non-transitive) cluster.
  assert.equal(clusters.find((c) => c.funder === DEPLOYER).memberCount, 2);

  assert.equal(r.clusteredConcentration.value.rawHolderCount, 8);
  assert.equal(r.clusteredConcentration.value.effectiveHolderCount, 3);
  // The five sybils hold 250 of 1000 between them — invisible in a per-address ranking
  // where each of them holds a modest 5%.
  const top = r.clusteredConcentration.value.topEntities[0];
  assert.equal(top.entity, `cluster:${FUNDER}`);
  assert.equal(top.shareOfSupply, 0.25);
  assert.match(r.clusteredConcentration.note, /FLOOR/);
});

test('a high-degree funder is reported as a hub, not silently merged', async () => {
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(chain()), hubThreshold: 3, chunkBlocks: 100n });
  assert.equal(r.fundingClusters.value.hubs.length, 1);
  assert.equal(r.fundingClusters.value.hubs[0].funder, FUNDER);
  assert.ok(!r.fundingClusters.value.clusters.some((c) => c.funder === FUNDER));
  // Refusing to merge the hub means the effective count stays high: exchange withdrawals
  // are not evidence of one owner, and this module will not pretend they are.
  assert.equal(r.clusteredConcentration.value.effectiveHolderCount, 7);
});

test('a range too large for the budget is unknown — never a partial ranking', async () => {
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(chain()), chunkBlocks: 10n, maxChunks: 5 });
  assert.equal(r.scan.known, false);
  assert.match(r.scan.reason, /over the budget of 5/);
  for (const f of ['holderCount', 'topHolders', 'concentration', 'clusteredConcentration']) {
    assert.equal(r[f].known, false, `${f} should be unknown`);
    assert.equal(r[f].value, null);
  }
});

test('one failed chunk discards the whole replay', async () => {
  const state = chain();
  state.override = (method, params) =>
    method === 'eth_getLogs' && BigInt(params[0].fromBlock) > 200n
      ? { error: { code: -32005, message: 'query returned more than 10000 results' } }
      : null;
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(state), chunkBlocks: 100n });

  assert.equal(r.scan.known, false);
  assert.match(r.scan.reason, /10000 results/);
  assert.match(r.scan.reason, /whole replay is discarded/);
  assert.equal(r.topHolders.known, false);
  assert.equal(r.topHolders.value, null);
});

test('a partial range withholds balances but still reports the clusters it saw', async () => {
  // Starting at block 3 misses the mint, so a fold gives net flows, not balances.
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(chain()), fromBlock: 3n, chunkBlocks: 100n });

  assert.equal(r.scan.known, true);
  assert.equal(r.scan.value.claimsFullHistory, false);
  assert.equal(r.topHolders.known, false);
  assert.match(r.topHolders.reason, /net flows/);
  assert.equal(r.concentration.known, false);
  assert.equal(r.clusteredConcentration.known, false);

  // Positive findings survive: these five wallets really were seeded from one address.
  assert.equal(r.fundingClusters.known, true);
  assert.equal(r.fundingClusters.value.clusters.find((c) => c.funder === FUNDER).memberCount, 5);
  assert.match(r.fundingClusters.note, /FLOOR on clustering/);
});

test('a supply that does not reconcile withholds the ranking', async () => {
  const state = chain();
  state.contracts[TOKEN].totalSupply = 2000n * E18; // half the supply was minted elsewhere
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter: adapterFor(state), chunkBlocks: 100n });

  assert.equal(r.totalSupply.known, true);
  assert.equal(r.topHolders.known, false);
  assert.match(r.topHolders.reason, /does NOT equal totalSupply/);
});

test('a dead node yields unknown everywhere, never an empty holder list', async () => {
  const adapter = createEvmAdapter({ chain: 'bsc', url: 'http://fake', fetchImpl: deadNodeFetch(), retries: 0, timeoutMs: 50 });
  const r = await checkHolders(TOKEN, { chain: 'bsc', adapter });
  for (const [field, v] of Object.entries(r)) {
    assert.equal(v.known, false, `${field} claimed knowledge against a dead node`);
    assert.equal(v.value, null);
    assert.notDeepEqual(v.value, []);
  }
});

test('caller mistakes throw; chain facts do not', async () => {
  const adapter = adapterFor(chain());
  await assert.rejects(() => checkHolders(TOKEN, { chain: 'bsc', adapter, topN: 0 }), RangeError);
  await assert.rejects(() => checkHolders(TOKEN, { chain: 'bsc', adapter, fromBlock: 3 }), TypeError);
  await assert.rejects(() => checkHolders(TOKEN, { chain: 'bsc' }), TypeError);

  const bad = await checkHolders('0xnope', { chain: 'bsc', adapter });
  assert.equal(bad.topHolders.known, false);
});
