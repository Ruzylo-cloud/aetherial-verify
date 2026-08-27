/**
 * Liquidity report for an EVM token: where the liquidity is, how deep it is, whether the LP
 * can be withdrawn, and — the field this module exists for — what a realistic sell actually
 * costs at the size someone would actually sell.
 *
 * The last one is the differentiator. Anyone can print a price. A price is a claim about an
 * infinitesimal trade; the number that decides whether a holder can exit is the price impact
 * of a real size against real reserves, and it is computed here from getReserves() with
 * integer constant-product math, never estimated.
 *
 * Every field returned is a sourced() or an unknown() from ../sources/index.mjs. There is no
 * third state and no default value: a reserve we failed to read is `unknown`, because a pool
 * depth reported as 0 because a node timed out is a false alarm, and a pool depth reported
 * as fine because a call reverted is a false all-clear. Both are worse than silence.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { normalizeAddress } from '../util/abi.mjs';
import { isAddress } from '../adapters/evm.mjs';
import { venuesFor, KNOWN_CHAINS, V3_FEE_TIERS } from './venues.mjs';
import { discoverV2Pairs, discoverV3Pools, readV2Reserves, readDecimals, readBalance } from './pools.mjs';
import { readLpDisposition } from './lp-lock.mjs';
import { getAmountOut, slippageBps, fractionOf, formatAmount } from './math.mjs';

export { getAmountOut, slippageBps, fractionOf, formatAmount } from './math.mjs';
export { readLpDisposition } from './lp-lock.mjs';
export { venuesFor, KNOWN_CHAINS } from './venues.mjs';

/** Sell sizes, as fractions of the pooled token reserve, that the curve always reports. */
const DEFAULT_CURVE = [0.001, 0.005, 0.01, 0.05, 0.10, 0.25];

const FIELDS = ['venues', 'v2Pairs', 'v3Pools', 'depth', 'lpTotalSupply', 'lpDisposition', 'sellImpact'];

/** Every field unknown for one shared reason — used for the early, whole-report failures. */
function allUnknown(reason, meta) {
  const out = {};
  for (const f of FIELDS) out[f] = unknown(reason, meta);
  return out;
}

/**
 * @param {string} tokenAddress ERC-20 under scrutiny
 * @param {object} opts
 * @param {string} opts.chain one of KNOWN_CHAINS ('bsc', 'base', ...)
 * @param {object} opts.adapter adapter from createEvmAdapter() (or any object with the same
 *   ethCall/getLogs shape — tests inject a fake, which is why this is a parameter)
 * @param {number} [opts.sellFractionOfPool=0.01] headline sell size, as a fraction of the
 *   token side of the deepest pool
 * @param {bigint} [opts.sellAmountRaw] exact sell size in raw token units; overrides the
 *   fraction, because "can I get out of MY position" is the question people actually have
 * @param {string} [opts.deployer] deployer address, enabling the 'freely-held' LP verdict
 * @param {number} [opts.quotePriceUsd] USD price of the quote asset; enables depth in USD
 * @returns {Promise<Record<string, object>>}
 */
export async function checkLiquidity(tokenAddress, opts = {}) {
  const { chain, adapter, sellFractionOfPool = 0.01, sellAmountRaw, deployer, quotePriceUsd } = opts;
  const at = new Date().toISOString();

  // Programmer errors throw. A missing adapter is a bug in the caller, not a fact about a
  // chain, and swallowing it into unknown() would hide the bug behind a plausible report.
  if (!adapter || typeof adapter.ethCall !== 'function') {
    throw new TypeError('checkLiquidity requires opts.adapter with an ethCall() method (see createEvmAdapter)');
  }
  if (sellAmountRaw !== undefined && typeof sellAmountRaw !== 'bigint') {
    throw new TypeError('opts.sellAmountRaw must be a bigint — token amounts are never floats');
  }

  // Bad user input, by contrast, is a fact we report.
  if (!isAddress(tokenAddress)) {
    return allUnknown(`not a 20-byte hex address: ${JSON.stringify(tokenAddress)}`, { at });
  }
  const token = normalizeAddress(tokenAddress);

  const venues = venuesFor(chain);
  if (!venues) {
    return allUnknown(`no venue registry for chain ${JSON.stringify(chain)}; this library knows: ${KNOWN_CHAINS.join(', ')}`, { at });
  }

  const out = {};
  const venueLabel =
    `${venues.factories.length} V2 factories x ${venues.quotes.length} quotes, ` +
    `${venues.v3Factories.length} V3 factories x ${venues.quotes.length} quotes x ${V3_FEE_TIERS.length} fee tiers`;

  out.venues = sourced(
    {
      v2Factories: venues.factories.map((f) => f.name),
      v3Factories: venues.v3Factories.map((f) => f.name),
      quotes: venues.quotes.map((q) => q.name),
      lockers: venues.lockers.map((l) => l.name),
    },
    {
      call: `static registry for chain ${chain}`, at,
      note: 'The scope of every other field in this report. A venue not listed here was not checked, ' +
        'and liquidity sitting there is invisible to this report — absent, not zero.',
    }
  );

  const dec = await readDecimals(adapter, token);

  // --- discovery ----------------------------------------------------------------------
  const v2 = await discoverV2Pairs(adapter, token, venues);
  const v3 = await discoverV3Pools(adapter, token, venues);

  // A discovery sweep in which every single call failed established nothing at all. Saying
  // "0 pairs found" there would be the exact failure this library is built to refuse.
  if (v2.found.length === 0 && v2.errors.length === v2.asked.length && v2.asked.length > 0) {
    out.v2Pairs = unknown(
      `all ${v2.asked.length} factory getPair() calls failed (${v2.errors[0]}) — no V2 pair was ruled out`,
      { call: 'factory.getPair(token, quote)', at }
    );
  } else {
    out.v2Pairs = sourced(
      v2.found.map((p) => ({ pair: p.pair, venue: p.venue, quote: p.quote, feeBps: p.feeBps })),
      {
        call: `factory.getPair(token, quote) x ${v2.asked.length}`, at,
        note: v2.found.length === 0
          ? `Checked ${v2.asked.join(', ')} and found none. This is "no V2 pair on the venues we checked", NOT "no liquidity".` +
            (v2.errors.length ? ` ${v2.errors.length} of those calls failed and could be hiding a pair.` : '')
          : `Checked ${v2.asked.length} factory/quote combinations.` + (v2.errors.length ? ` ${v2.errors.length} failed: ${v2.errors.join('; ')}` : ''),
      }
    );
  }

  if (v3.asked.length === 0) {
    out.v3Pools = unknown(`no V3 factory is registered for chain ${chain}, so concentrated-liquidity pools were not checked at all`, { at });
  } else if (v3.found.length === 0 && v3.errors.length === v3.asked.length) {
    out.v3Pools = unknown(`all ${v3.asked.length} factory getPool() calls failed (${v3.errors[0]}) — no V3 pool was ruled out`, { call: 'factory.getPool(tokenA, tokenB, fee)', at });
  } else {
    out.v3Pools = sourced(
      v3.found.map((p) => ({ pool: p.pool, venue: p.venue, quote: p.quote, feeTier: p.feeTier })),
      {
        call: `factory.getPool(token, quote, fee) x ${v3.asked.length}`, at,
        note: 'Existence only. A V3 pool address exists from the moment it is created, with or without liquidity in it; ' +
          'depth below is its raw token balances, which is an UPPER bound on what is tradeable near the current price.' +
          (v3.errors.length ? ` ${v3.errors.length} of the getPool() calls failed.` : ''),
      }
    );
  }

  // --- reserves / depth ---------------------------------------------------------------
  const priced = [];
  const reserveErrors = [];
  for (const p of v2.found) {
    const r = await readV2Reserves(adapter, p, token);
    if (!r.ok) { reserveErrors.push(`${p.venue}/${p.quote} ${p.pair}: ${r.error}`); continue; }
    priced.push({ ...p, reserveToken: r.reserveToken, reserveQuote: r.reserveQuote });
  }

  const v3Depth = [];
  for (const p of v3.found) {
    const bt = await readBalance(adapter, token, p.pool);
    const bq = await readBalance(adapter, p.quoteAddress, p.pool);
    if (!bt.ok || !bq.ok) { reserveErrors.push(`${p.venue}/${p.quote}/${p.feeTier} ${p.pool}: ${(bt.ok ? bq.error : bt.error)}`); continue; }
    v3Depth.push({ ...p, balanceToken: bt.value, balanceQuote: bq.value });
  }

  if (priced.length === 0 && v3Depth.length === 0) {
    // Three different reasons produce no depth, and collapsing them would be exactly the
    // failure this library refuses: "we could not ask" must never read as "we found none".
    const discoveryFailed = out.v2Pairs.known === false;
    const why = discoveryFailed
      ? `pool discovery itself failed, so no pool was ruled in OR out: ${out.v2Pairs.reason}`
      : v2.found.length + v3.found.length === 0
        ? `no pool was found on the venues checked (${venueLabel}), so there is nothing to measure — this is not a depth of zero, it is an absence of a measurement` +
          (v2.errors.length ? ` (${v2.errors.length} of ${v2.asked.length} discovery calls also failed: ${v2.errors[0]})` : '')
        : `found ${v2.found.length + v3.found.length} pool address(es) but could not read depth for any: ${reserveErrors.join('; ')}`;
    out.depth = unknown(why, { call: 'pair.getReserves() / erc20.balanceOf(pool)', at });
    out.lpTotalSupply = unknown(why, { at });
    out.lpDisposition = unknown(why, { at });
    out.sellImpact = unknown(`a sell cannot be simulated without reserves: ${why}`, { at });
    return out;
  }

  // Deepest V2 pair by quote-side reserve, normalised to 18 decimals first. Comparing raw
  // reserves across quote assets would rank a 0.02 WETH pool above a 28 USDC one purely
  // because WETH has twelve more decimal places — a unit bug that silently picks the wrong
  // pool to simulate against. Even normalised this is still a heuristic (it treats a unit of
  // every quote asset as equally valuable), which is why it is stated on the field.
  const comparable = (p) => p.reserveQuote * 10n ** BigInt(Math.max(0, 18 - p.quoteDecimals));
  priced.sort((a, b) => (comparable(b) > comparable(a) ? 1 : comparable(b) < comparable(a) ? -1 : 0));
  const deepest = priced[0] ?? null;

  out.depth = sourced(
    {
      v2: priced.map((p) => ({
        pair: p.pair, venue: p.venue, quote: p.quote, feeBps: p.feeBps,
        reserveTokenRaw: p.reserveToken.toString(),
        reserveQuoteRaw: p.reserveQuote.toString(),
        reserveToken: formatAmount(p.reserveToken, dec.decimals),
        reserveQuote: formatAmount(p.reserveQuote, p.quoteDecimals),
        ...(typeof quotePriceUsd === 'number' && quotePriceUsd > 0
          ? { quoteSideUsd: Number(formatAmount(p.reserveQuote, p.quoteDecimals)) * quotePriceUsd,
              totalUsd: Number(formatAmount(p.reserveQuote, p.quoteDecimals)) * quotePriceUsd * 2 }
          : {}),
      })),
      v3: v3Depth.map((p) => ({
        pool: p.pool, venue: p.venue, quote: p.quote, feeTier: p.feeTier,
        balanceTokenRaw: p.balanceToken.toString(),
        balanceQuoteRaw: p.balanceQuote.toString(),
        balanceToken: formatAmount(p.balanceToken, dec.decimals),
        balanceQuote: formatAmount(p.balanceQuote, p.quoteDecimals),
      })),
      tokenDecimals: dec.decimals,
      usdPricing: typeof quotePriceUsd === 'number' && quotePriceUsd > 0 ? 'caller-supplied quote price' : 'none — raw and formatted units only',
    },
    {
      call: `pair.getReserves() x ${priced.length} + erc20.balanceOf(pool) x ${v3Depth.length * 2}`, at,
      note: [
        'Raw units are authoritative; formatted values are display only.',
        dec.assumed ? `decimals() could not be read (${dec.error}); 18 was ASSUMED, so every formatted figure here may be off by orders of magnitude — the raw values are not affected.` : `Token decimals read from chain: ${dec.decimals}.`,
        'V3 figures are pool token balances, an upper bound on tradeable depth: liquidity parked outside the current tick range is included in the balance but is not available to a trade at the current price.',
        reserveErrors.length ? `${reserveErrors.length} pool(s) could not be read and are ABSENT from these totals: ${reserveErrors.join('; ')}` : 'Every discovered pool was read successfully.',
        typeof quotePriceUsd === 'number' && quotePriceUsd > 0 ? 'USD figures use a price supplied by the caller, not read from chain.' : 'No USD figures: this library does not fetch prices. Pass opts.quotePriceUsd to enable them.',
      ].join(' '),
    }
  );

  // --- LP disposition, on the deepest V2 pair -----------------------------------------
  if (!deepest) {
    const why = 'LP burn/lock is a property of a V2 pair\'s LP ERC-20; only V3 pools were found, and a V3 position is an NFT with no single LP supply to measure';
    out.lpTotalSupply = unknown(why, { at });
    out.lpDisposition = unknown(why, { at });
  } else {
    const lp = await readLpDisposition(adapter, deepest.pair, venues, { deployer });
    out.lpTotalSupply = lp.lpTotalSupply;
    out.lpDisposition = lp.lpDisposition;
  }

  // --- the sell simulation ------------------------------------------------------------
  if (!deepest) {
    out.sellImpact = unknown(
      'no V2 pair was found, and constant-product math does not apply to a V3 pool: price impact there depends on the ' +
      'distribution of liquidity across ticks, which cannot be reconstructed from balances. Reporting a V2 number for a ' +
      'V3 pool would be a confident wrong answer, so this is unknown.',
      { at }
    );
    return out;
  }

  let headline;
  let sizeBasis;
  try {
    headline = sellAmountRaw !== undefined ? sellAmountRaw : fractionOf(deepest.reserveToken, sellFractionOfPool);
    sizeBasis = sellAmountRaw !== undefined ? 'caller-supplied raw amount' : `${sellFractionOfPool * 100}% of the pooled token reserve`;
  } catch (err) {
    // A malformed sell size is a caller bug — rethrow rather than dress it as a finding.
    throw err;
  }

  const impact = slippageBps(headline, deepest.reserveToken, deepest.reserveQuote, deepest.feeBps);
  const amountOut = getAmountOut(headline, deepest.reserveToken, deepest.reserveQuote, deepest.feeBps);
  if (impact === null || amountOut === null) {
    out.sellImpact = unknown(
      `a sell of ${headline} raw units cannot be simulated against reserves of ` +
      `${deepest.reserveToken}/${deepest.reserveQuote} — the size rounds to zero, or a reserve is empty`,
      { call: `constant-product simulation on ${deepest.pair}`, at }
    );
    return out;
  }

  const curve = DEFAULT_CURVE.map((f) => {
    const amt = fractionOf(deepest.reserveToken, f);
    const bps = slippageBps(amt, deepest.reserveToken, deepest.reserveQuote, deepest.feeBps);
    const outAmt = getAmountOut(amt, deepest.reserveToken, deepest.reserveQuote, deepest.feeBps);
    return {
      sellFractionOfPool: f,
      sellAmount: formatAmount(amt, dec.decimals),
      slippageBps: bps === null ? null : Number(bps),
      slippagePercent: bps === null ? null : Number(bps) / 100,
      proceeds: outAmt === null ? null : formatAmount(outAmt, deepest.quoteDecimals),
    };
  });

  out.sellImpact = sourced(
    {
      pair: deepest.pair,
      venue: `${deepest.venue}/${deepest.quote}`,
      poolFeeBps: deepest.feeBps,
      sizeBasis,
      sellAmountRaw: headline.toString(),
      sellAmount: formatAmount(headline, dec.decimals),
      proceedsRaw: amountOut.toString(),
      proceeds: formatAmount(amountOut, deepest.quoteDecimals),
      proceedsAsset: deepest.quote,
      slippageBps: Number(impact),
      slippagePercent: Number(impact) / 100,
      curve,
    },
    {
      call: `constant-product getAmountOut() over live getReserves() on ${deepest.pair}`, at,
      note: [
        'Computed from the reserves actually read at this block — not modelled, not estimated.',
        `The pool fee of ${deepest.feeBps}bps is INCLUDED, so even a dust-sized sell floors near ${deepest.feeBps}bps. That is what the seller pays.`,
        'ASSUMPTIONS: a single-hop sell into this one pair; no routing across venues, which would reduce impact; no MEV or sandwiching, which would increase it.',
        'NOT INCLUDED: fee-on-transfer / reflection taxes. Those are applied by the token contract outside the pool and are invisible to this math, so a taxed token costs MORE than this number says.',
        'Reserves are a snapshot; a large trade landing before yours changes every figure here.',
        priced.length > 1 ? `Simulated against the deepest of ${priced.length} pairs by quote-side reserve normalised to 18 decimals; comparing depth across different quote ASSETS is still a heuristic — a unit of WBNB and a unit of USDT are not the same money.` : 'Only one V2 pair was found, so no cross-venue depth comparison was needed.',
      ].join(' '),
    }
  );

  return out;
}

export default checkLiquidity;
