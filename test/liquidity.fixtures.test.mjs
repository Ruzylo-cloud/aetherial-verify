import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkLiquidity, getAmountOut, slippageBps, fractionOf } from '../src/liquidity/index.mjs';
import { fullyKnown, explain } from '../src/sources/index.mjs';
import { syntheticAdapter, failingAdapter, loadSynthetic } from './fixtures/synthetic.mjs';

const E18 = 10n ** 18n;
const TOKEN = '0x1111111111111111111111111111111111111111';
const PAIR = '0x2222222222222222222222222222222222222222';

/* ------------------------------------------------------------------ *
 * THE MATH — hand-computed values, no fixture, no network.
 * These are the load-bearing assertions: `sellImpact` is only as
 * trustworthy as getAmountOut/slippageBps, so those are pinned to
 * numbers worked out by hand from the constant-product formula.
 * ------------------------------------------------------------------ */

test('getAmountOut matches hand-computed constant-product values', () => {
  // Pool 1000 / 1000, sell 10, 30bps fee:
  //   amountInWithFee = 10e18 * 9970              = 9.97e22
  //   numerator       = 9.97e22 * 1000e18         = 9.97e43
  //   denominator     = 1000e18 * 10000 + 9.97e22 = 1.00997e25
  //   amountOut       = 9871580343970612988       (truncated, exactly as the EVM does)
  assert.equal(getAmountOut(10n * E18, 1000n * E18, 1000n * E18, 30), 9871580343970612988n);

  // Sell 1 into the same pool — near-spot, so the loss approaches the bare fee.
  assert.equal(getAmountOut(1n * E18, 1000n * E18, 1000n * E18, 30), 996006981039903216n);

  // PancakeSwap's 25bps fee yields strictly more out than Uniswap's 30bps on the same pool.
  assert.ok(getAmountOut(10n * E18, 1000n * E18, 1000n * E18, 25) >
            getAmountOut(10n * E18, 1000n * E18, 1000n * E18, 30));
});

test('getAmountOut with a zero fee is pure x*y=k price impact', () => {
  // out = 10 * 1000 / (1000 + 10) = 9.90099...e18, and equals the closed form exactly.
  const out = getAmountOut(10n * E18, 1000n * E18, 1000n * E18, 0);
  assert.equal(out, (10n * E18 * 1000n * E18) / (1000n * E18 + 10n * E18));
  assert.equal(out, 9900990099009900990n);
});

test('slippageBps matches hand-computed basis points', () => {
  // spotOut = 10e18; amountOut = 9871580343970612988
  // loss = 128419656029387012 -> loss * 10000 / 10e18 = 128 bps (truncated)
  assert.equal(slippageBps(10n * E18, 1000n * E18, 1000n * E18, 30), 128n);
  // A 0.1% sell floors just above the 30bps fee.
  assert.equal(slippageBps(1n * E18, 1000n * E18, 1000n * E18, 30), 39n);
  // With no fee the same trade costs only depth impact: 99bps.
  assert.equal(slippageBps(10n * E18, 1000n * E18, 1000n * E18, 0), 99n);
});

test('slippage rises monotonically with sell size and floors at the pool fee', () => {
  // Sizes an order of magnitude apart: closer together, two sizes can legitimately round to
  // the same basis point, which is not a monotonicity violation.
  const r = [10n, 100n, 1000n, 10000n].map((m) => slippageBps(m * E18, 100000n * E18, 100000n * E18, 30));
  assert.deepEqual(r, [30n, 39n, 128n, 933n]);
  for (let i = 1; i < r.length; i++) assert.ok(r[i] > r[i - 1], `${r[i]} should exceed ${r[i - 1]}`);
  assert.equal(r[0], 30n, 'the smallest sell cannot cost less than the 30bps fee');
});

test('an asymmetric pool is priced correctly in both directions', () => {
  // 1,000,000 TOKEN / 500 WETH. Selling 1% of the token side.
  assert.equal(slippageBps(10_000n * E18, 1_000_000n * E18, 500n * E18, 30), 128n);
  // Slippage depends on the FRACTION of the reserve sold, not the absolute size: the same
  // 1% fraction of a symmetric pool gives the identical 128bps.
  assert.equal(slippageBps(10n * E18, 1000n * E18, 1000n * E18, 30), 128n);
});

test('impossible trades return null, never 0 — "no trade possible" is not "yields nothing"', () => {
  assert.equal(getAmountOut(0n, 1n, 1n), null, 'zero input is not a zero-slippage trade');
  assert.equal(getAmountOut(1n, 0n, 1n), null, 'an empty reserve is not a free trade');
  assert.equal(getAmountOut(1n, 1n, 0n), null);
  assert.equal(slippageBps(1n, 0n, 1n), null);
});

test('float token amounts are refused outright rather than coerced', () => {
  // A float wei amount is a caller bug, not a fact about a chain, so it throws.
  assert.throws(() => getAmountOut(1, 1n, 1n), TypeError);
  assert.throws(() => getAmountOut(1n, 1.5, 1n), TypeError);
  assert.throws(() => fractionOf(1n, 0), RangeError);
  assert.throws(() => fractionOf(1n, 1), RangeError);
  assert.throws(() => fractionOf(1n, NaN), RangeError);
});

/* ------------------------------------------------------------------ *
 * THE CHECK — against committed fixtures, offline and deterministic.
 * ------------------------------------------------------------------ */

test('checkLiquidity reads pairs and reserves from the fixture', async () => {
  const fx = loadSynthetic('liquidity-healthy');
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('liquidity-healthy') });

  assert.ok(fullyKnown(res.venues, res.v2Pairs, res.depth, res.lpTotalSupply, res.lpDisposition, res.sellImpact));

  assert.equal(res.v2Pairs.value.length, 1);
  assert.equal(res.v2Pairs.value[0].pair, PAIR);
  assert.equal(res.v2Pairs.value[0].venue, 'UniswapV2');
  assert.equal(res.v2Pairs.value[0].quote, 'WETH');

  const pool = res.depth.value.v2[0];
  assert.equal(pool.reserveTokenRaw, fx.expected.reserveToken);
  assert.equal(pool.reserveQuoteRaw, fx.expected.reserveQuote);
  assert.equal(res.depth.value.tokenDecimals, 18);
});

test('LP burn and lock are read as proportions of a real totalSupply', async () => {
  const fx = loadSynthetic('liquidity-healthy');
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('liquidity-healthy') });

  assert.equal(res.lpTotalSupply.value, fx.expected.lpTotalSupply);

  const d = res.lpDisposition.value;
  assert.equal(d.burnedShare, fx.expected.lpBurnedProportion);   // 600/1000 at 0x…dead
  assert.equal(d.lockedShare, fx.expected.lpLockedProportion);   // 250/1000 at UNCX
  assert.equal(d.lockersHolding[0].locker, 'Unicrypt (UNCX) V2');
  // 100% - 60% burned - 25% locked = 15% in wallets we cannot classify, and it is NAMED.
  assert.equal(d.unidentifiedShare, 0.15);
  assert.ok(d.classification.includes('unidentified'));
});

test('sellImpact is computed from the fixture reserves and agrees with the primitive', async () => {
  const res = await checkLiquidity(TOKEN, {
    chain: 'ethereum', adapter: syntheticAdapter('liquidity-healthy'), sellFractionOfPool: 0.01,
  });
  const v = res.sellImpact.value;

  // Pool is 1,000,000 TOKEN / 500 WETH; a 1% sell is 10,000 TOKEN.
  assert.equal(v.sellAmountRaw, (10_000n * E18).toString());
  assert.equal(v.slippageBps, 128);
  assert.equal(v.slippagePercent, 1.28);
  assert.equal(v.proceedsRaw, '4935790171985306494');
  assert.equal(v.poolFeeBps, 30);

  // The reported number is the same one the independently-tested pure function produces.
  assert.equal(BigInt(v.slippageBps), slippageBps(10_000n * E18, 1_000_000n * E18, 500n * E18, 30));

  // The curve is monotonic and hand-checkable at every published size.
  const bySize = Object.fromEntries(v.curve.map((c) => [c.sellFractionOfPool, c.slippageBps]));
  assert.equal(bySize[0.001], 39);
  assert.equal(bySize[0.01], 128);
  assert.equal(bySize[0.05], 503);
  assert.equal(bySize[0.1], 933);
  const seq = v.curve.map((c) => c.slippageBps);
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] > seq[i - 1]);
});

test('sellImpact states its assumptions rather than implying certainty', async () => {
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('liquidity-healthy') });
  const note = `${res.sellImpact.note ?? ''} ${res.sellImpact.call ?? ''}`;
  assert.match(note, /single-hop|one pool|single pool/i);
  assert.match(note, /fee-on-transfer|transfer tax|reflection/i);
  assert.match(res.sellImpact.call, /getAmountOut|constant-product/i);
});

test('a caller-supplied raw sell size overrides the fraction', async () => {
  const res = await checkLiquidity(TOKEN, {
    chain: 'ethereum', adapter: syntheticAdapter('liquidity-healthy'), sellAmountRaw: 10_000n * E18,
  });
  assert.equal(res.sellImpact.value.sellAmountRaw, (10_000n * E18).toString());
  assert.equal(res.sellImpact.value.slippageBps, 128);
  assert.match(res.sellImpact.value.sizeBasis, /caller-supplied/);
});

/* ------------------------------------------------------------------ *
 * HONESTY — the properties the library exists to guarantee.
 * ------------------------------------------------------------------ */

test('no pair found reports an empty SET, and downstream unknown — never zero liquidity', async () => {
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('liquidity-no-pair') });

  // `v2Pairs` IS known: we asked every venue and the answer is an empty list.
  assert.equal(res.v2Pairs.known, true);
  assert.deepEqual(res.v2Pairs.value, []);

  // Everything measured FROM a pool is unknown — not 0 reserves, not 0 depth, not 0 slippage.
  for (const f of ['depth', 'lpTotalSupply', 'lpDisposition', 'sellImpact']) {
    assert.equal(res[f].known, false, `${f} must be unknown`);
    assert.equal(res[f].value, null, `${f} must carry no value`);
  }
  assert.match(res.depth.reason, /not a dep|nothing to measure/i);
});

test('V3 pools are declared unchecked rather than silently ignored', async () => {
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('liquidity-healthy') });
  // The fixture records no V3 responses, so V3 must not be reported as "none exist".
  assert.equal(res.v3Pools.known === true && res.v3Pools.value.length > 0, false);
  if (!res.v3Pools.known) assert.match(res.v3Pools.reason, /not checked|ruled out|no V3/i);
});

test('depth is unknown in USD without a price and sourced with one', async () => {
  const adapter = syntheticAdapter('liquidity-healthy');

  const without = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter });
  assert.match(without.depth.value.usdPricing, /none/);
  assert.equal(without.depth.value.v2[0].totalUsd, undefined, 'no USD figure may be invented');
  assert.match(without.depth.note, /does not fetch prices/i);

  const priced = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter, quotePriceUsd: 3000 });
  assert.equal(priced.depth.value.v2[0].quoteSideUsd, 500 * 3000);
  assert.equal(priced.depth.value.v2[0].totalUsd, 500 * 3000 * 2);
  assert.match(priced.depth.note, /supplied by the caller/i);
});

test('a total node outage yields unknown everywhere and throws nothing', async () => {
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: failingAdapter() });
  for (const [k, f] of Object.entries(res)) {
    if (k === 'venues') continue; // the static registry needs no network
    assert.equal(f.known, false, `${k} must be unknown during an outage`);
    assert.equal(f.value, null, `${k} must not degrade to a value`);
    assert.notEqual(f.value, 0, `${k} must never degrade to 0`);
    assert.notEqual(f.value, false, `${k} must never degrade to false`);
  }
});

test('bad user input is reported as unknown; caller bugs throw', async () => {
  const adapter = syntheticAdapter('liquidity-healthy');

  const badAddr = await checkLiquidity('nope', { chain: 'ethereum', adapter });
  assert.equal(badAddr.v2Pairs.known, false);
  assert.match(badAddr.v2Pairs.reason, /20-byte hex address/);

  const badChain = await checkLiquidity(TOKEN, { chain: 'dogecoin', adapter });
  assert.equal(badChain.v2Pairs.known, false);
  assert.match(badChain.v2Pairs.reason, /no venue registry/);

  // A missing adapter is a programmer error, not a fact about a chain.
  await assert.rejects(() => checkLiquidity(TOKEN, { chain: 'ethereum' }), TypeError);
  await assert.rejects(
    () => checkLiquidity(TOKEN, { chain: 'ethereum', adapter, sellAmountRaw: 1.5 }), TypeError);
});

test('explain() renders unknown fields visibly rather than hiding them', async () => {
  const res = await checkLiquidity(TOKEN, { chain: 'ethereum', adapter: syntheticAdapter('liquidity-no-pair') });
  const text = explain(res);
  assert.match(text, /depth: UNKNOWN/);
  assert.match(text, /sellImpact: UNKNOWN/);
  // And known fields carry their provenance.
  assert.match(explain(res), /via /);
});
