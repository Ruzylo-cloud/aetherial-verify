/**
 * Constant-product math, checked against values computed by hand (see the comments) rather
 * than against the implementation's own output. A test that recomputes the formula it is
 * testing proves only that the code is self-consistent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAmountOut, slippageBps, fractionOf, formatAmount } from '../src/liquidity/math.mjs';

const E18 = 10n ** 18n;

test('getAmountOut matches the hand-computed Uniswap V2 result', () => {
  // reserves 1000 token / 100 quote, 25bps pool (PancakeSwap), selling 10 token (1%).
  //   amountInWithFee = 10e18 * 9975              = 9.975e22
  //   numerator       = 9.975e22 * 100e18         = 9.975e42
  //   denominator     = 1000e18 * 10000 + 9.975e22 = 1.009975e25
  //   amountOut       = 987648209114086982        (truncated, as the EVM would)
  assert.equal(getAmountOut(10n * E18, 1000n * E18, 100n * E18, 25), 987648209114086982n);
});

test('slippage includes the pool fee and the depth impact', () => {
  // spotOut = 10e18 * 100e18 / 1000e18 = 1e18 exactly.
  // loss = 1e18 - 987648209114086982 = 12351790885913018 -> 123 bps.
  assert.equal(slippageBps(10n * E18, 1000n * E18, 100n * E18, 25), 123n);
  // A 25% sell into the same pool: 2016 bps. The curve is convex, so a 25x bigger size
  // costs far more than 25x the impact — the exact fact a flat price quote conceals.
  assert.equal(slippageBps(250n * E18, 1000n * E18, 100n * E18, 25), 2016n);
});

test('a dust sell floors at roughly the pool fee, never below it', () => {
  const bps = slippageBps(E18 / 1000n, 1000n * E18, 100n * E18, 30);
  assert.ok(bps >= 29n && bps <= 31n, `expected ~30bps for a 30bps pool, got ${bps}`);
});

test('impossible trades are null, never zero', () => {
  // Zero is a legitimate answer to "how much do I receive"; it must never be the answer to
  // "can this trade happen at all". These return null so a caller cannot conflate them.
  assert.equal(getAmountOut(0n, 1000n * E18, 100n * E18, 25), null);
  assert.equal(getAmountOut(E18, 0n, 100n * E18, 25), null);
  assert.equal(getAmountOut(E18, 1000n * E18, 0n, 25), null);
  assert.equal(slippageBps(E18, 1000n * E18, 0n, 25), null);
});

test('float token amounts are a programmer error and throw', () => {
  assert.throws(() => getAmountOut(1.5, 1000n * E18, 100n * E18, 25), TypeError);
  assert.throws(() => getAmountOut(E18, 1000n * E18, 100n * E18, 10_000), RangeError);
  assert.throws(() => fractionOf(1000n * E18, 1.5), RangeError);
  assert.throws(() => fractionOf(1000n * E18, 0), RangeError);
});

test('fractionOf stays in integer math', () => {
  assert.equal(fractionOf(1000n * E18, 0.01), 10n * E18);
  assert.equal(fractionOf(1000n * E18, 0.005), 5n * E18);
  // A sell size that rounds below one wei is 0n, which the report turns into unknown()
  // rather than simulating a zero-size trade.
  assert.equal(fractionOf(10n, 0.001), 0n);
});

test('formatAmount is display-only and lossless to read', () => {
  assert.equal(formatAmount(1234500000000000000n, 18), '1.2345');
  assert.equal(formatAmount(1000000n, 6), '1');
  assert.equal(formatAmount(0n, 18), '0');
});
