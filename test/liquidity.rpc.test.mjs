/**
 * Liquidity module tests. No network: every adapter here is built over a canned fetchImpl.
 *
 * The failure paths are tested at least as hard as the success paths, because the failure
 * paths are the product. A scanner that reports depth correctly and reports "0 liquidity"
 * when a node times out has shipped a catastrophic false signal with a green test suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEvmAdapter } from '../src/adapters/evm.mjs';
import { checkLiquidity } from '../src/liquidity/index.mjs';
import { venuesFor } from '../src/liquidity/venues.mjs';
import { fakeFetch, deadNodeFetch } from './fixtures/fake-chain.mjs';

const E18 = 10n ** 18n;
const bsc = venuesFor('bsc');
const PANCAKE = bsc.factories[0].address;
const WBNB = bsc.quotes[0].address;
const PANCAKE_V3 = bsc.v3Factories[0].address;
const UNI_V3 = bsc.v3Factories[1].address;
const LOCKER = bsc.lockers[0].address;

const TOKEN = '0x1111111111111111111111111111111111111111';
const PAIR = '0x2222222222222222222222222222222222222222';
const DEPLOYER = '0x3333333333333333333333333333333333333333';
const DEAD = '0x000000000000000000000000000000000000dead';

/** One healthy PancakeSwap pair: 1000 TKN against 100 WBNB, LP entirely burned. */
function healthyChain(overrides = {}) {
  return {
    blockNumber: 1000n,
    contracts: {
      [TOKEN]: { decimals: 18, totalSupply: 10_000n * E18, balances: {} },
      [PANCAKE]: { pairs: { [`${TOKEN}/${WBNB}`]: PAIR } },
      [PANCAKE_V3]: { pools: {} },
      [UNI_V3]: { pools: {} },
      [PAIR]: {
        token0: TOKEN,
        reserves: [1000n * E18, 100n * E18],
        totalSupply: 316n * E18,
        balances: { [DEAD]: 316n * E18 },
        ...(overrides.pair ?? {}),
      },
    },
  };
}

const adapterFor = (state) => createEvmAdapter({ chain: 'bsc', url: 'http://fake', fetchImpl: fakeFetch(state), retries: 0 });

test('a healthy pair reports sourced depth and a hand-checkable sell impact', async () => {
  const report = await checkLiquidity(TOKEN, { chain: 'bsc', adapter: adapterFor(healthyChain()), sellFractionOfPool: 0.01 });

  assert.equal(report.depth.known, true);
  assert.equal(report.depth.value.v2[0].reserveTokenRaw, (1000n * E18).toString());
  assert.equal(report.depth.value.v2[0].reserveQuote, '100');
  assert.equal(report.depth.value.tokenDecimals, 18);

  // Same figures as test/math.test.js, but arrived at through discovery + reserves + fee
  // resolved from the venue registry (PancakeSwap = 25bps).
  assert.equal(report.sellImpact.known, true);
  assert.equal(report.sellImpact.value.poolFeeBps, 25);
  assert.equal(report.sellImpact.value.slippageBps, 123);
  assert.equal(report.sellImpact.value.proceedsRaw, '987648209114086982');
  assert.equal(report.sellImpact.value.curve.at(-1).sellFractionOfPool, 0.25);
  assert.equal(report.sellImpact.value.curve.at(-1).slippageBps, 2016);
  assert.match(report.sellImpact.call, /getReserves/);
  assert.match(report.sellImpact.note, /fee-on-transfer/);
});

test('an explicit sell size overrides the fraction, because that is the real question', async () => {
  const report = await checkLiquidity(TOKEN, { chain: 'bsc', adapter: adapterFor(healthyChain()), sellAmountRaw: 250n * E18 });
  assert.equal(report.sellImpact.value.slippageBps, 2016);
  assert.equal(report.sellImpact.value.sizeBasis, 'caller-supplied raw amount');
});

test('a float sell size is a programmer error, not a finding', async () => {
  await assert.rejects(
    () => checkLiquidity(TOKEN, { chain: 'bsc', adapter: adapterFor(healthyChain()), sellAmountRaw: 1.5 }),
    TypeError
  );
  await assert.rejects(() => checkLiquidity(TOKEN, { chain: 'bsc' }), TypeError);
});

test('a dead node yields unknown on every field — never 0, never false, never []', async () => {
  const adapter = createEvmAdapter({ chain: 'bsc', url: 'http://fake', fetchImpl: deadNodeFetch(), retries: 0, timeoutMs: 50 });
  const report = await checkLiquidity(TOKEN, { chain: 'bsc', adapter });

  for (const [field, r] of Object.entries(report)) {
    if (field === 'venues') continue; // the registry is static and knowable without a node
    assert.equal(r.known, false, `${field} claimed to be known against a dead node`);
    assert.equal(r.value, null, `${field} carried a value`);
    assert.notEqual(r.value, 0);
    assert.ok(r.reason.length > 20, `${field} needs a usable reason, got ${r.reason}`);
  }
  assert.match(report.depth.reason, /ECONNREFUSED|no V2 pair|could not/i);
});

test('a reserves read that fails is unknown depth, not zero depth', async () => {
  // Discovery succeeds, so we KNOW a pair exists; only getReserves() fails. The dangerous
  // outcome would be "pool found, depth 0" — a rug signal invented by a flaky node.
  const state = healthyChain();
  state.override = (method, params) =>
    method === 'eth_call' && String(params[0].data).startsWith('0x0902f1ac')
      ? { error: { code: -32000, message: 'execution timeout' } }
      : null;
  const report = await checkLiquidity(TOKEN, { chain: 'bsc', adapter: adapterFor(state) });

  assert.equal(report.v2Pairs.known, true);
  assert.equal(report.v2Pairs.value.length, 1);
  assert.equal(report.depth.known, false);
  assert.equal(report.depth.value, null);
  assert.match(report.depth.reason, /execution timeout/);
  assert.equal(report.sellImpact.known, false);
});

test('finding no pair is a sourced empty set with its scope stated, not a verdict', async () => {
  const state = healthyChain();
  state.contracts[PANCAKE] = { pairs: {} };
  const report = await checkLiquidity(TOKEN, { chain: 'bsc', adapter: adapterFor(state) });

  assert.equal(report.v2Pairs.known, true);
  assert.deepEqual(report.v2Pairs.value, []);
  assert.match(report.v2Pairs.note, /NOT "no liquidity"/);
  // Depth, however, is unknown — not zero. Nothing was measured.
  assert.equal(report.depth.known, false);
  assert.equal(report.sellImpact.known, false);
});

test('LP burned, locked and unidentified are three different answers', async () => {
  const burned = await checkLiquidity(TOKEN, { chain: 'bsc', adapter: adapterFor(healthyChain()) });
  assert.equal(burned.lpDisposition.value.classification, 'burned');
  assert.equal(burned.lpDisposition.value.burnedShare, 1);
  assert.equal(burned.lpDisposition.value.unidentifiedShare, 0);

  const locked = await checkLiquidity(TOKEN, {
    chain: 'bsc',
    adapter: adapterFor(healthyChain({ pair: { balances: { [LOCKER]: 316n * E18 } } })),
  });
  assert.equal(locked.lpDisposition.value.classification, 'locked');
  assert.equal(locked.lpDisposition.value.lockedShare, 1);
  assert.equal(locked.lpDisposition.value.lockersHolding[0].address, LOCKER);
  assert.match(locked.lpDisposition.note, /EXPIRY is not read/);

  // LP sitting at an address we cannot name is NOT "unlocked" — it is unidentified, and the
  // note says so in as many words.
  const held = await checkLiquidity(TOKEN, {
    chain: 'bsc',
    adapter: adapterFor(healthyChain({ pair: { balances: { [DEPLOYER]: 316n * E18 } } })),
  });
  assert.equal(held.lpDisposition.value.classification, 'unidentified');
  assert.equal(held.lpDisposition.value.burnedShare, 0);
  assert.match(held.lpDisposition.note, /does NOT mean the LP is unlocked/);

  // With the deployer named, the same chain state becomes a stronger, different claim.
  const named = await checkLiquidity(TOKEN, {
    chain: 'bsc',
    deployer: DEPLOYER,
    adapter: adapterFor(healthyChain({ pair: { balances: { [DEPLOYER]: 316n * E18 } } })),
  });
  assert.equal(named.lpDisposition.value.classification, 'freely-held');
  assert.equal(named.lpDisposition.value.deployerHeldShare, 1);
});

test('an unknown chain and a malformed address are reported, not thrown', async () => {
  const adapter = adapterFor(healthyChain());
  const badChain = await checkLiquidity(TOKEN, { chain: 'dogechain', adapter });
  assert.equal(badChain.depth.known, false);
  assert.match(badChain.depth.reason, /no venue registry/);

  const badAddress = await checkLiquidity('not-an-address', { chain: 'bsc', adapter });
  assert.equal(badAddress.sellImpact.known, false);
  assert.match(badAddress.sellImpact.reason, /20-byte hex address/);
});
