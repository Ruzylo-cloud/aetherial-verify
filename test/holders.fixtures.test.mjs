import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkHolders, TRANSFER_TOPIC, foldBalances } from '../src/holders/index.mjs';
import { fullyKnown, explain } from '../src/sources/index.mjs';
import { syntheticAdapter, failingAdapter, loadSynthetic } from './fixtures/synthetic.mjs';

const E18 = 10n ** 18n;
const FX = loadSynthetic('holders-sybil');
const TOKEN = FX.token;
const PAIR = FX.pair;
const DEPLOYER = FX.deployer;
const FUNDER = FX.funder;
const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD = '0x000000000000000000000000000000000000dead';

const run = (opts = {}) =>
  checkHolders(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('holders-sybil'), topN: 20, ...opts });

/* ------------------------------------------------------------------ *
 * Fixture shape (all values hand-set in holders-sybil.json):
 *   deployer mints 1,000,000 -> 600k to the LP pair, 100k to 0x…dead,
 *   100k to one funder which fans out 4 x 20k to sybil wallets.
 *   The pair then sells 5 x 20k to independent buyers.
 *   Balances: deployer 200k, funder 20k, 4 sybils x 20k, 5 buyers x 20k.
 * ------------------------------------------------------------------ */

test('the Transfer topic is derived, and equals the canonical ERC-20 hash', () => {
  assert.equal(TRANSFER_TOPIC, '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
});

test('balances are reconstructed correctly from Transfer logs', async () => {
  const res = await run();
  assert.ok(fullyKnown(res.totalSupply, res.scan, res.holderCount, res.topHolders, res.concentration));

  assert.equal(res.totalSupply.value.raw, (1_000_000n * E18).toString());
  assert.equal(res.holderCount.value, 11);

  const byAddr = Object.fromEntries(res.topHolders.value.map((h) => [h.address, BigInt(h.balanceRaw)]));
  assert.equal(byAddr[DEPLOYER], 200_000n * E18);   // 1,000,000 - 600k - 100k - 100k
  assert.equal(byAddr[FUNDER], 20_000n * E18);      // 100k received, 4 x 20k sent on
  for (const s of FX.sybils) assert.equal(byAddr[s], 20_000n * E18);
  for (const i of FX.independents) assert.equal(byAddr[i], 20_000n * E18);
});

test('a transfer to 0x…dead is NOT treated as a supply-reducing burn', async () => {
  // Regression guard. `_burn` emits Transfer(from, 0x0) and lowers totalSupply(); sending to
  // 0x…dead is an ordinary transfer that leaves totalSupply() alone. Counting 0x…dead as a
  // burn makes the reconstructed supply fall 100k short of totalSupply(), and the
  // reconciliation then refuses to report ANY holder figures — a false refusal on most
  // real tokens. This fixture sends 100k to 0x…dead precisely to pin that behaviour.
  const res = await run();
  assert.equal(res.holderCount.known, true, 'holders must still reconcile despite the 0x…dead transfer');

  const folded = foldBalances(
    [
      { from: ZERO, to: DEPLOYER, value: 1_000n },   // mint: supply +1000
      { from: DEPLOYER, to: DEAD, value: 100n },     // ordinary transfer: supply unchanged
      { from: DEPLOYER, to: ZERO, value: 50n },      // real burn: supply -50
    ],
    { burnAddresses: [ZERO] }
  );
  assert.equal(folded.minted, 1_000n);
  assert.equal(folded.burned, 50n, 'only the transfer to 0x0 reduces supply');
  assert.equal(folded.circulating, 950n);
  assert.equal(folded.balances.get(DEAD), 100n, '0x…dead still holds a balance');
});

test('the AMM pair is auto-discovered and excluded from holders', async () => {
  const res = await run();

  // Discovered by asking the factories, not supplied by the caller.
  assert.deepEqual(res.scan.value.knownPairs, [{ pair: PAIR, venue: 'UniswapV2', quote: 'WETH' }]);
  assert.ok(res.scan.value.infrastructureExcluded.includes(PAIR));
  assert.ok(res.scan.value.infrastructureExcluded.includes(DEAD));

  const addrs = res.topHolders.value.map((h) => h.address);
  assert.ok(!addrs.includes(PAIR), 'the AMM pair must never be listed as a holder');
  assert.ok(!addrs.includes(DEAD));
  assert.equal(res.topHolders.value[0].address, DEPLOYER);

  // Counting the pool would have made it the "top holder" at 50% of supply — the exact
  // false headline this exclusion exists to prevent.
  assert.equal(res.topHolders.value[0].shareOfSupply, 0.2);
});

test('concentration is reported against total supply and says so', async () => {
  const res = await run();
  const c = res.concentration.value;
  // 11 holders x their balances = 400k of a 1,000,000 supply. The remaining 600k is the
  // pool (500k) and the dead address (100k), neither of which is a participant.
  assert.equal(c.topNBalanceRaw, (400_000n * E18).toString());
  assert.equal(c.topNShareOfSupply, 0.4);
  assert.equal(c.holderCount, 11);
  assert.match(res.concentration.note, /AMM pairs/i);
});

test('fundingClusters collapses the sybil fan-out into one entity', async () => {
  const res = await run();
  const f = res.fundingClusters.value;

  assert.equal(f.clusterCount, 1);
  const cluster = f.clusters[0];
  assert.equal(cluster.funder, FUNDER);
  assert.equal(cluster.memberCount, 4);
  assert.deepEqual(cluster.members.map((m) => m.address).sort(), [...FX.sybils].sort());

  const cc = res.clusteredConcentration.value;
  assert.equal(cc.rawHolderCount, 11);
  assert.equal(cc.effectiveHolderCount, 8, '11 wallets, 4 of which are one entity');

  // The cluster outranks its own members and is labelled as a cluster.
  const clusterEntity = cc.topEntities.find((e) => e.isCluster);
  assert.equal(clusterEntity.balanceRaw, (80_000n * E18).toString());
  assert.equal(clusterEntity.shareOfSupply, 0.08);
});

test('buyers funded by the LP pair are NOT clustered together', async () => {
  // All five independents received their tokens from the pool. A naive one-hop grouping
  // reports them as a single 5-wallet cluster; buying from a pool is not a funding
  // relationship, and the pair is infrastructure.
  const res = await run();
  const clustered = res.fundingClusters.value.clusters.flatMap((c) => c.members.map((m) => m.address));
  for (const i of FX.independents) assert.ok(!clustered.includes(i), `${i} must not be clustered`);
  assert.ok(!res.fundingClusters.value.clusters.some((c) => c.funder === PAIR));
});

test('a high-fan-out funder is treated as a hub, not as collusion', async () => {
  // An airdrop contract or CEX withdrawal address funds thousands of unrelated wallets.
  // Below the threshold the funder is a cluster; at or above it, it is a hub and dropped.
  const strict = await run({ hubThreshold: 3 });
  assert.equal(strict.fundingClusters.value.hubCount, 1);
  assert.equal(strict.fundingClusters.value.clusterCount, 0);
  assert.equal(strict.fundingClusters.value.hubThreshold, 3);

  const lax = await run({ hubThreshold: 50 });
  assert.equal(lax.fundingClusters.value.clusterCount, 1);
});

test('fundingClusters states its one-hop scope and its false-positive modes', async () => {
  const res = await run();
  const note = `${res.fundingClusters.note ?? ''} ${res.clusteredConcentration.note ?? ''}`;
  assert.match(note, /one hop|first inbound|single hop/i);
  assert.match(note, /exchange|CEX|airdrop|hub/i);
});

test('topN is honoured', async () => {
  const res = await run({ topN: 3 });
  assert.equal(res.topHolders.value.length, 3);
  assert.equal(res.concentration.value.topN, 3);
});

test('caller-supplied exclusions are applied', async () => {
  const res = await run({ exclude: [DEPLOYER] });
  assert.ok(!res.topHolders.value.some((h) => h.address === DEPLOYER));
  assert.equal(res.holderCount.value, 10);
  assert.ok(res.scan.value.infrastructureExcluded.includes(DEPLOYER));
});

/* ------------------------------------------------------------------ *
 * HONESTY — failures become unknown(), never a clean-looking zero.
 * ------------------------------------------------------------------ */

test('a node outage yields unknown on every field, never an empty holder set', async () => {
  const res = await checkHolders(TOKEN, { chain: 'ethereum', adapter: failingAdapter() });
  for (const [k, f] of Object.entries(res)) {
    assert.equal(f.known, false, `${k} must be unknown during an outage`);
    assert.equal(f.value, null, `${k} must carry no value`);
    assert.notEqual(f.value, 0, `${k} must never degrade to 0`);
    assert.notEqual(f.value, false);
  }
});

test('a partial scan refuses to report balances rather than reporting wrong ones', async () => {
  // Starting above genesis means the replay sees net flows, not balances. A partial replay
  // is a different quantity, not a partial answer.
  const res = await run({ fromBlock: 6n });
  assert.equal(res.scan.value.claimsFullHistory, false);
  assert.equal(res.topHolders.known, false);
  assert.equal(res.concentration.known, false);
  assert.match(res.topHolders.reason, /reconcile|block 0|partial|full history/i);
});

test('an over-budget block range is refused outright, not silently truncated', async () => {
  const res = await run({ chunkBlocks: 1n, maxChunks: 2 });
  assert.equal(res.scan.known, false);
  assert.match(res.scan.reason, /budget|over the budget/i);
  assert.equal(res.topHolders.known, false);
  assert.equal(res.topHolders.value, null);
});

test('a mid-scan getLogs failure discards the whole replay', async () => {
  let n = 0;
  const base = syntheticAdapter('holders-sybil');
  const flaky = {
    ...base,
    getLogs: async (f) => (++n === 2 ? { ok: false, error: 'chunk 2 timed out' } : base.getLogs(f)),
  };
  const res = await checkHolders(TOKEN, { chain: 'ethereum', adapter: flaky, chunkBlocks: 5n, maxChunks: 25 });
  assert.equal(res.scan.known, false);
  assert.match(res.scan.reason, /discarded|chunk 2 timed out/i);
  assert.equal(res.topHolders.known, false);
});

test('bad input is reported; a missing adapter is a caller bug', async () => {
  const bad = await checkHolders('nope', { chain: 'ethereum', adapter: syntheticAdapter('holders-sybil') });
  assert.equal(bad.topHolders.known, false);
  assert.match(bad.topHolders.reason, /address/i);

  await assert.rejects(() => checkHolders(TOKEN, { chain: 'ethereum' }), TypeError);
});

test('ERC-721 Transfer logs (4 topics) are ignored, not folded into balances', async () => {
  const nftLog = {
    address: TOKEN,
    topics: [TRANSFER_TOPIC, '0x' + '0'.repeat(64), '0x' + '0'.repeat(24) + 'a'.repeat(40), '0x' + '0'.repeat(63) + '1'],
    data: '0x',
    blockNumber: 9,
    logIndex: 999,
  };
  const base = syntheticAdapter('holders-sybil');
  const withNft = { ...base, getLogs: async (f) => {
    const r = await base.getLogs(f);
    return { ok: true, result: [...r.result, ...(Number(BigInt(f.toBlock)) >= 9 && Number(BigInt(f.fromBlock)) <= 9 ? [nftLog] : [])] };
  } };
  const res = await checkHolders(TOKEN, { chain: 'ethereum', adapter: withNft, topN: 20 });
  assert.equal(res.holderCount.value, 11, 'the ERC-721 log must not create a holder');
  assert.equal(res.concentration.value.topNBalanceRaw, (400_000n * E18).toString());
});

test('explain() renders holder results with provenance', async () => {
  const text = explain(await run());
  assert.match(text, /concentration:/);
  assert.match(text, /via /);
});
