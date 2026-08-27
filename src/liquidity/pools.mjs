/**
 * Reading pools off-chain-free: every fact here comes from an eth_call through the injected
 * adapter, and every failure comes back as a typed result rather than a thrown error or a
 * zero. `readUint` returning `null` is load-bearing — callers must branch on it and emit
 * unknown(), because a reserve we could not read reported as 0 is the single most damaging
 * false signal this library could produce.
 */

import { encodeCall, words, toUint, toAddress, normalizeAddress } from '../util/abi.mjs';
import { V3_FEE_TIERS } from './venues.mjs';

/**
 * One eth_call, decoded to 32-byte words.
 * @returns {{ok:true, words:string[]}|{ok:false, error:string}} never throws for a chain
 *   failure; a revert and a dead node are different strings, and both survive to the report.
 */
export async function callWords(adapter, to, signature, args = []) {
  const data = encodeCall(signature, args);
  const res = await adapter.ethCall(to, data);
  if (!res || res.ok !== true) return { ok: false, error: (res && res.error) || `${signature}: no response` };
  if (!res.result || res.result === '0x') {
    return { ok: false, error: `${signature} on ${to}: empty returndata (reverted, or not that kind of contract)` };
  }
  const w = words(res.result);
  if (!w.length) return { ok: false, error: `${signature} on ${to}: returndata shorter than one word` };
  return { ok: true, words: w };
}

/** A single uint256 return value, or null. Null means "not established", never zero. */
export async function readUint(adapter, to, signature, args = []) {
  const r = await callWords(adapter, to, signature, args);
  if (!r.ok) return { ok: false, error: r.error };
  const v = toUint(r.words[0]);
  return v === null ? { ok: false, error: `${signature} on ${to}: returndata is not a uint` } : { ok: true, value: v };
}

/** A single address return value, or null. */
export async function readAddress(adapter, to, signature, args = []) {
  const r = await callWords(adapter, to, signature, args);
  if (!r.ok) return { ok: false, error: r.error };
  const a = toAddress(r.words[0]);
  return a === null ? { ok: false, error: `${signature} on ${to}: returndata is not an address` } : { ok: true, value: a };
}

/**
 * ERC-20 decimals, with an explicit "assumed" flag.
 *
 * Falling back to 18 is standard practice and it is also how display bugs get shipped, so
 * the fallback is never silent: the caller receives `assumed: true` and puts it in the note.
 */
export async function readDecimals(adapter, token) {
  const r = await readUint(adapter, token, 'decimals()');
  if (!r.ok) return { decimals: 18, assumed: true, error: r.error };
  const d = Number(r.value);
  if (!Number.isInteger(d) || d < 0 || d > 36) {
    return { decimals: 18, assumed: true, error: `decimals() returned ${r.value}, outside any plausible range` };
  }
  return { decimals: d, assumed: false };
}

/**
 * Find V2-style pairs for `token` against each registered quote asset.
 *
 * A factory that fails to answer is recorded in `errors`, NOT dropped: "we asked four
 * factories, one was unreachable" is a materially different report from "we asked four".
 */
export async function discoverV2Pairs(adapter, token, venues) {
  const found = [];
  const asked = [];
  const errors = [];
  for (const factory of venues.factories) {
    for (const quote of venues.quotes) {
      const label = `${factory.name}/${quote.name}`;
      asked.push(label);
      const r = await readAddress(adapter, factory.address, 'getPair(address,address)', [token, quote.address]);
      if (!r.ok) { errors.push(`${label}: ${r.error}`); continue; }
      if (r.value === '0x0000000000000000000000000000000000000000') continue;
      found.push({
        kind: 'v2',
        pair: r.value,
        venue: factory.name,
        feeBps: factory.feeBps,
        quote: quote.name,
        quoteAddress: quote.address,
        quoteDecimals: quote.decimals,
      });
    }
  }
  return { found, asked, errors };
}

/**
 * Find concentrated-liquidity (V3) pools across every registered fee tier.
 *
 * We report their existence and their token balances, and we stop there. A V3 pool's
 * tradeable depth depends on where liquidity sits relative to the current tick, which cannot
 * be reconstructed from balances — so slippage for a V3 pool is reported as unknown with
 * that reason, rather than computed with a V2 formula that does not apply.
 */
export async function discoverV3Pools(adapter, token, venues) {
  const found = [];
  const asked = [];
  const errors = [];
  for (const factory of venues.v3Factories) {
    for (const quote of venues.quotes) {
      for (const fee of V3_FEE_TIERS) {
        const label = `${factory.name}/${quote.name}/${fee}`;
        asked.push(label);
        const r = await readAddress(adapter, factory.address, 'getPool(address,address,uint24)', [token, quote.address, fee]);
        if (!r.ok) { errors.push(`${label}: ${r.error}`); continue; }
        if (r.value === '0x0000000000000000000000000000000000000000') continue;
        found.push({
          kind: 'v3', pool: r.value, venue: factory.name, feeTier: fee,
          quote: quote.name, quoteAddress: quote.address, quoteDecimals: quote.decimals,
        });
      }
    }
  }
  return { found, asked, errors };
}

/**
 * Reserves for one V2 pair, oriented so `reserveToken` is always the token under scrutiny.
 *
 * getReserves() and token0() are read together because the orientation is not optional: a
 * report that silently assumes token0 is the subject is wrong exactly half the time, and
 * wrong in the direction of overstating depth on the pairs where it matters.
 */
export async function readV2Reserves(adapter, pairInfo, token) {
  const rw = await callWords(adapter, pairInfo.pair, 'getReserves()');
  if (!rw.ok) return { ok: false, error: rw.error };
  if (rw.words.length < 2) return { ok: false, error: `getReserves() on ${pairInfo.pair}: fewer than two words returned` };
  const t0 = await readAddress(adapter, pairInfo.pair, 'token0()');
  if (!t0.ok) return { ok: false, error: t0.error };
  const r0 = toUint(rw.words[0]);
  const r1 = toUint(rw.words[1]);
  if (r0 === null || r1 === null) return { ok: false, error: `getReserves() on ${pairInfo.pair}: reserves did not decode as uints` };
  const tokenIsToken0 = t0.value === normalizeAddress(token);
  return {
    ok: true,
    reserveToken: tokenIsToken0 ? r0 : r1,
    reserveQuote: tokenIsToken0 ? r1 : r0,
    tokenIsToken0,
  };
}

/** ERC-20 balance of `holder` in `erc20`. Failure is a reason string, never 0n. */
export async function readBalance(adapter, erc20, holder) {
  return readUint(adapter, erc20, 'balanceOf(address)', [holder]);
}
