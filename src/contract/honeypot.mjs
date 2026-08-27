/**
 * Honeypot simulation — a buy that works and a sell that reverts.
 *
 * The signature is asymmetry, and asymmetry is why both halves must be simulated. A token
 * whose transfers all revert is broken, not a honeypot; a token whose buys and sells both
 * work has not been shown to be safe. Only "buy succeeds, sell reverts" carries the claim.
 *
 * Both legs are simulated AT THE TOKEN LEVEL, as transfers to and from the liquidity pair,
 * rather than as router swaps. This is deliberate. Routing a real swap in a simulation means
 * funding an account, approving, and encoding a dynamic path array, and it fails for reasons
 * that have nothing to do with the token (slippage, deadline, an empty pair). A honeypot's
 * trap almost always lives in the token's own `_transfer`, keyed on whether the pair is the
 * sender or the recipient — which is exactly what these two calls exercise.
 *
 * WHAT THIS CANNOT CATCH, stated plainly because the failure is silent:
 *   - traps implemented in the pair or in a custom router rather than in the token;
 *   - traps that trigger on a block/time delay, a sell count, or a per-wallet cooldown;
 *   - traps gated on tx.origin or on a whitelist the simulated sender happens to be on;
 *   - anything at all when the node cannot carry state between calls (see the fallback note).
 * A clean result here is "no block observed by this method", and the note says so on every
 * single emission. It is never "safe".
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isAddress } from '../adapters/evm.mjs';
import {
  SIM_RECIPIENT, encodeTransfer, encodeBalanceOf, decodeUint,
  simulateSequence, callSucceeded, failureReason, callFrom, findPair,
} from './sim.mjs';

/** Shared shape for both the simulated and the degraded path, so callers read one thing. */
function verdictField(value, { call, note }) {
  return sourced(value, { call, note });
}

/**
 * CHECKS: whether a transfer OUT of the liquidity pair (a buy) and a transfer back INTO it
 * (a sell) succeed, in that order, against current chain state.
 * CANNOT determine: everything in the module header. Read it before quoting this field.
 *
 * @param {string} token
 * @param {{adapter:object, chain?:string, block?:string, pair?:string, amount?:bigint}} opts
 * @returns {Promise<{honeypot:object}>}
 * @throws {Error} for a malformed address or missing adapter.
 */
export async function simulateHoneypot(token, opts = {}) {
  if (!isAddress(token)) throw new Error(`simulateHoneypot: "${token}" is not a 20-byte hex address`);
  const { adapter, chain, block = 'latest' } = opts;
  if (!adapter) throw new Error('simulateHoneypot requires an adapter');
  const net = chain ?? adapter.chain ?? 'evm';

  // --- locate the venue --------------------------------------------------------------------
  let pair = opts.pair;
  let pairVia = 'caller-supplied pair';
  if (!pair) {
    const found = await findPair(token, { adapter, chain, block });
    if (!found.ok) {
      return {
        honeypot: unknown(
          `honeypot: ${found.error}. With no pair there is nothing to buy from or sell into, ` +
          `so no simulation was run. This is not a clean result.`,
          { call: found.via }
        ),
      };
    }
    pair = found.pair;
    pairVia = found.via;
  }
  if (!isAddress(pair)) throw new Error(`simulateHoneypot: pair "${pair}" is not a 20-byte hex address`);

  // --- size the trade ----------------------------------------------------------------------
  let amount = opts.amount;
  if (amount === undefined) {
    const balRes = await adapter.ethCall(token, encodeBalanceOf(pair), block);
    const bal = balRes.ok ? decodeUint(balRes.result) : null;
    if (bal === null || bal === 0n) {
      return {
        honeypot: unknown(
          `honeypot: the pair ${pair} holds no readable token balance ` +
          `(${balRes.ok ? 'zero or undecodable' : balRes.error}), so a buy cannot be sized. ` +
          `An empty pair is a liquidity finding, not a honeypot finding.`,
          { call: `eth_call balanceOf(${pair}) on ${token} @ ${net}` }
        ),
      };
    }
    amount = bal / 10000n > 0n ? bal / 10000n : 1n;
  }
  // Sell only half of what was bought, so the leg cannot fail merely because a buy tax left
  // the simulated wallet short. A sell revert then means the token refused, not arithmetic.
  const sellAmount = amount / 2n > 0n ? amount / 2n : 1n;

  const buyLeg = { from: pair, to: token, data: encodeTransfer(SIM_RECIPIENT, amount) };
  const sellLeg = { from: SIM_RECIPIENT, to: token, data: encodeTransfer(pair, sellAmount) };
  const call = `eth_simulateV1 [buy: pair->wallet, sell: wallet->pair] on ${token} @ ${net} (pair via ${pairVia})`;

  const sim = await simulateSequence(adapter, [buyLeg, sellLeg], block);

  if (sim.ok) {
    const [buy, sell] = sim.results;
    const buyOk = callSucceeded(buy);
    const sellOk = callSucceeded(sell);

    if (!buyOk) {
      // Without a working buy the sell leg is meaningless: the wallet never received anything,
      // so its revert says nothing about sellability.
      return {
        honeypot: unknown(
          `honeypot: the buy leg reverted (${failureReason(buy)}), so the sell leg proves ` +
          `nothing — the simulated wallet never held any tokens. A failed simulation is ` +
          `neither "honeypot" nor "safe".`,
          { call }
        ),
      };
    }

    return {
      honeypot: verdictField(
        {
          detected: !sellOk,
          verdict: sellOk ? 'no-block-observed' : 'sell-reverted',
          buy: 'succeeded',
          sell: sellOk ? 'succeeded' : `reverted: ${failureReason(sell)}`,
          method: 'eth_simulateV1',
          pair,
          buyAmount: amount.toString(),
          sellAmount: sellAmount.toString(),
        },
        {
          call,
          note: sellOk
            ? `A buy and a sell both simulated cleanly at block ${block}. This is ` +
              `"no block observed by this method" — NOT a safety claim. Time-, count- and ` +
              `origin-gated traps, and traps living in the pair or router rather than the ` +
              `token, all pass this check. Read the module header before quoting it.`
            : `THE HONEYPOT SIGNATURE: tokens moved out of the pair to a fresh wallet, and the ` +
              `same wallet could not send half of them back. Confirm against a second node ` +
              `before acting — a single endpoint's simulation is one machine's opinion, and ` +
              `a maxTxAmount or cooldown can produce this shape without malice.`,
        }
      ),
    };
  }

  // --- degraded path: no state-carrying simulation available --------------------------------
  // Each leg is an independent eth_call, so the sell is made from an address that never
  // received the buy. Many tokens revert that for balance reasons alone, which is why this
  // path may only ever report unknown — it can never clear a token and never convict one.
  const buyRes = await callFrom(adapter, buyLeg, block);
  const fallbackCall =
    `eth_call transfer() with an explicit sender, two independent calls, on ${token} @ ${net} ` +
    `(eth_simulateV1 unavailable: ${sim.error})`;

  if (!buyRes.ok) {
    return {
      honeypot: unknown(
        `honeypot: no state-carrying simulation (${sim.error}) and the standalone buy leg also ` +
        `failed (${buyRes.error}). Nothing was established either way.`,
        { call: fallbackCall }
      ),
    };
  }
  return {
    honeypot: unknown(
      `honeypot: this node does not support eth_simulateV1 (${sim.error}). The buy leg alone ` +
      `simulated cleanly, but a sell CANNOT be simulated without carrying the bought balance ` +
      `into the next call, and a sell run from an unfunded wallet reverts for reasons that ` +
      `have nothing to do with a honeypot. Re-run against a node exposing eth_simulateV1. ` +
      `A buy that works is not evidence of anything on its own.`,
      { call: fallbackCall }
    ),
  };
}

export default simulateHoneypot;
