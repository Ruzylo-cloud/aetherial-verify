/**
 * Constant-product (Uniswap V2) swap math, in integer arithmetic only.
 *
 * These functions are pure and take no adapter: the whole point of separating them is that
 * the number a user is shown can be checked against hand-computed values in a test, with no
 * network anywhere near it. Floats are never used — a rounding drift of one wei in a price
 * quote is a bug you cannot see and cannot reproduce, so every operation here is BigInt and
 * truncates exactly the way the on-chain contract does.
 */

const BPS = 10_000n;

/** Programmer-error guard: these are bugs in the caller, not facts about a chain. */
function requireBigInts(names, values) {
  for (let i = 0; i < values.length; i++) {
    if (typeof values[i] !== 'bigint') {
      throw new TypeError(`${names[i]} must be a bigint (got ${typeof values[i]}) — token amounts are never floats`);
    }
  }
}

/**
 * Exact-input swap output, the Uniswap V2 `getAmountOut`:
 *
 *     amountInWithFee = amountIn * (10000 - feeBps)
 *     amountOut       = amountInWithFee * reserveOut
 *                       / (reserveIn * 10000 + amountInWithFee)
 *
 * The fee is deducted from the input BEFORE it joins the reserve, which is why the fee term
 * appears in both numerator and denominator rather than being subtracted at the end. The
 * division truncates toward zero, matching the EVM, so this returns the same wei count the
 * pool would.
 *
 * @returns {bigint|null} raw output units; null when the trade cannot happen at all
 *   (empty reserve, zero size) — deliberately null rather than 0n, so a caller cannot
 *   mistake "no trade is possible" for "the trade yields nothing".
 */
export function getAmountOut(amountIn, reserveIn, reserveOut, feeBps = 30) {
  requireBigInts(['amountIn', 'reserveIn', 'reserveOut'], [amountIn, reserveIn, reserveOut]);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new RangeError(`feeBps must be an integer in [0, 10000); got ${feeBps}`);
  }
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return null;
  const amountInWithFee = amountIn * (BPS - BigInt(feeBps));
  return (amountInWithFee * reserveOut) / (reserveIn * BPS + amountInWithFee);
}

/**
 * What a seller actually loses against the marginal ("spot") price, in basis points.
 *
 *     spotOut     = amountIn * reserveOut / reserveIn     — the quoted price, zero depth impact
 *     slippageBps = (spotOut - amountOut) * 10000 / spotOut
 *
 * This is the number the product exists to publish. A price quote without it is what
 * misleads a buyer: the quote is true for an infinitesimal size and false for the size they
 * would actually sell.
 *
 * WHAT IS INCLUDED: the pool's swap fee AND the depth impact of the size. A tiny sell into a
 * 25bps pool therefore floors near 25bps — that is correct, the seller really pays it.
 * WHAT IS NOT INCLUDED: fee-on-transfer / reflection taxes (applied by the token outside the
 * pool), multi-hop routing, and MEV. This is not a honeypot detector.
 *
 * @returns {bigint|null} basis points, or null when the inputs cannot produce a trade
 */
export function slippageBps(amountIn, reserveIn, reserveOut, feeBps = 30) {
  const amountOut = getAmountOut(amountIn, reserveIn, reserveOut, feeBps);
  if (amountOut === null) return null;
  const spotOut = (amountIn * reserveOut) / reserveIn;
  if (spotOut <= 0n) return null;
  return ((spotOut - amountOut) * BPS) / spotOut;
}

/**
 * Scale a reserve by a fraction while staying in integer math.
 * Fractions arrive from humans as floats ("sell 1% of the pool"); they are converted once,
 * here, at a fixed 1e9 precision, and never touch a token amount again.
 */
export function fractionOf(reserve, fraction) {
  if (typeof reserve !== 'bigint') throw new TypeError('reserve must be a bigint');
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction >= 1) {
    throw new RangeError(`fraction must be a finite number strictly between 0 and 1; got ${fraction}`);
  }
  return (reserve * BigInt(Math.round(fraction * 1e9))) / 1_000_000_000n;
}

/** Display-only rendering of a raw amount. Never feed the result back into math. */
export function formatAmount(raw, decimals) {
  if (typeof raw !== 'bigint') throw new TypeError('raw must be a bigint');
  const d = BigInt(decimals);
  const base = 10n ** d;
  const whole = raw / base;
  const frac = (raw % base).toString().padStart(Number(d), '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
