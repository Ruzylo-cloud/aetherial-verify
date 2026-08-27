/**
 * Transfer tax — measured, not guessed.
 *
 * The selector scan in scan.mjs can say "this bytecode contains setSellFee". It cannot say
 * what the fee IS, cannot tell a buy fee from a sell fee, and cannot see a fee implemented
 * inside _transfer with no external accessor. That is why this module exists: it moves tokens
 * in a simulation and compares what arrived against what was sent.
 *
 * The measurement needs state to carry between calls (balanceOf → transfer → balanceOf), so
 * it requires `eth_simulateV1`. Most free public RPC endpoints do not expose it. When it is
 * absent the result is `unknown` naming the missing method — NOT "0% tax". A scanner that
 * prints 0% because it could not measure has told the user the single most dangerous lie
 * this library exists to prevent.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isAddress } from '../adapters/evm.mjs';
import { SIGNATURES, heuristicField, hasBytecode } from './scan.mjs';
import {
  SIM_RECIPIENT, encodeTransfer, encodeBalanceOf, decodeUint,
  simulateSequence, callSucceeded, failureReason, findRecentHolder,
} from './sim.mjs';

/**
 * CHECKS: the delivered/sent ratio of one simulated transfer, expressed in basis points.
 * CANNOT determine: buy-vs-sell asymmetry (that needs a router round trip — see honeypot.mjs),
 * a fee that only triggers above a threshold, a fee the owner has not switched on yet, or a
 * fee applied to a holder other than the one sampled.
 *
 * @param {string} token
 * @param {{adapter:object, chain?:string, block?:string, holder?:string, amount?:bigint}} opts
 * @returns {Promise<{transferTax:object}>}
 * @throws {Error} for a malformed address or missing adapter.
 */
export async function checkTransferTax(token, opts = {}) {
  if (!isAddress(token)) throw new Error(`checkTransferTax: "${token}" is not a 20-byte hex address`);
  const { adapter, chain, block = 'latest' } = opts;
  if (!adapter) throw new Error('checkTransferTax requires an adapter');
  const net = chain ?? adapter.chain ?? 'evm';
  const call = `eth_simulateV1 [balanceOf, transfer, balanceOf] on ${token} @ ${net}`;

  // --- pick a sender that actually holds tokens ------------------------------------------
  let holder = opts.holder;
  let holderVia = 'caller-supplied holder';
  if (!holder) {
    const found = await findRecentHolder(token, { adapter, chain, exclude: [SIM_RECIPIENT] });
    if (!found.ok) {
      return {
        transferTax: unknown(
          `transferTax: no sender to simulate from — ${found.error}. Without a holder there is ` +
          `no transfer to measure; this is not evidence of a zero tax.`,
          { call: found.via }
        ),
      };
    }
    holder = found.holder;
    holderVia = found.via;
  }
  if (!isAddress(holder)) throw new Error(`checkTransferTax: holder "${holder}" is not a 20-byte hex address`);

  // --- size the probe ---------------------------------------------------------------------
  // A thousandth of the sender's balance: large enough to survive integer truncation in a
  // percentage fee, small enough to stay under the maxTxAmount limits tax tokens tend to set.
  let amount = opts.amount;
  if (amount === undefined) {
    const balRes = await adapter.ethCall(token, encodeBalanceOf(holder), block);
    const bal = balRes.ok ? decodeUint(balRes.result) : null;
    if (bal === null || bal === 0n) {
      return {
        transferTax: unknown(
          `transferTax: could not read a non-zero balanceOf(${holder}) to size the probe ` +
          `(${balRes.ok ? 'balance was zero or undecodable' : balRes.error}).`,
          { call: `eth_call balanceOf(${holder}) on ${token} @ ${net}` }
        ),
      };
    }
    amount = bal / 1000n > 0n ? bal / 1000n : bal;
  }

  // --- measure -----------------------------------------------------------------------------
  const sim = await simulateSequence(adapter, [
    { to: token, data: encodeBalanceOf(SIM_RECIPIENT) },
    { from: holder, to: token, data: encodeTransfer(SIM_RECIPIENT, amount) },
    { to: token, data: encodeBalanceOf(SIM_RECIPIENT) },
  ], block);

  if (!sim.ok) {
    return {
      transferTax: unknown(
        `transferTax: state-carrying simulation unavailable (${sim.error}). Measuring a tax ` +
        `requires eth_simulateV1 (or an equivalent multi-call endpoint); a single eth_call ` +
        `discards state and cannot observe the delivered amount. Point this at a node that ` +
        `supports it. THIS IS NOT A ZERO-TAX RESULT.`,
        { call }
      ),
    };
  }

  const [beforeEntry, transferEntry, afterEntry] = sim.results;
  if (!callSucceeded(transferEntry)) {
    return {
      transferTax: unknown(
        `transferTax: the simulated transfer of ${amount} from ${holder} reverted ` +
        `(${failureReason(transferEntry)}). A revert measures no tax — but see the honeypot ` +
        `check, for which a sell-side revert is the signature.`,
        { call }
      ),
    };
  }
  const before = callSucceeded(beforeEntry) ? decodeUint(beforeEntry.returnData) : null;
  const after = callSucceeded(afterEntry) ? decodeUint(afterEntry.returnData) : null;
  if (before === null || after === null) {
    return {
      transferTax: unknown(
        `transferTax: the transfer simulated cleanly but balanceOf(${SIM_RECIPIENT}) did not ` +
        `decode to a uint256 (before=${beforeEntry && beforeEntry.returnData}, ` +
        `after=${afterEntry && afterEntry.returnData}). Non-standard balanceOf return shape.`,
        { call }
      ),
    };
  }

  const received = after - before;
  if (received < 0n || received > amount) {
    // A rebasing or reflection token can legitimately break the received<=sent assumption.
    // The arithmetic that follows would be meaningless, so no number is emitted at all.
    return {
      transferTax: unknown(
        `transferTax: implausible delta — sent ${amount}, recipient balance moved by ${received}. ` +
        `A rebasing or reflection token can do this legitimately, and any percentage derived ` +
        `from it would be fiction.`,
        { call }
      ),
    };
  }

  const taxBps = Number((amount - received) * 10000n / amount);
  return {
    transferTax: sourced(
      {
        detected: taxBps > 0,
        taxBps,
        taxPercent: taxBps / 100,
        sent: amount.toString(),
        received: received.toString(),
        sender: holder,
        recipient: SIM_RECIPIENT,
      },
      {
        call,
        note:
          `MEASURED, not inferred: one wallet-to-wallet transfer of ${amount} from ${holder} ` +
          `delivered ${received} at block ${block}, sender discovered via ${holderVia}. ` +
          `This is the tax on THIS path only. It CANNOT be assumed to equal the buy or sell ` +
          `tax through a DEX pair — many tokens charge nothing wallet-to-wallet and take their ` +
          `fee only on pair-side transfers. It also cannot see a fee the owner has not yet ` +
          `enabled, or one that triggers above a size threshold. 0 bps here means this ` +
          `transfer was untaxed, never that the token is untaxed.`,
      }
    ),
  };
}

export default checkTransferTax;

/**
 * The cheap, offline half of the same question: does the bytecode LOOK taxed?
 *
 * Kept beside the measurement deliberately, so a reader comparing the two sees what separates
 * them. This one names evidence — the fee-shaped signatures it found — and it will never
 * report a rate, because a 4-byte match cannot know one. `transferTax` above reports a rate
 * and no signatures, because a measurement cannot know what the code was called.
 *
 * @param {string} code 0x-prefixed deployed bytecode
 * @param {string} codeCall provenance string for the eth_getCode that produced it
 */
export function transferTaxHeuristic(code, codeCall) {
  if (!hasBytecode(code)) throw new Error('transferTaxHeuristic requires deployed bytecode; callers emit unknown() instead');
  return heuristicField(code, SIGNATURES.transferTax, `bytecode selector scan of ${codeCall}`,
    'THIS IS THE WEAKEST CHECK IN THE LIBRARY. It cannot read the tax RATE, cannot tell ' +
    'buy tax from sell tax, and cannot detect a tax implemented without any of these ' +
    'conventional names. It also cannot detect an owner-settable rate that is currently ' +
    'zero. Confirm by SIMULATING a transfer (see checkTransferTax in this module, which ' +
    'needs an eth_simulateV1-capable node) and comparing balance deltas. Never quote a tax ' +
    'percentage from this field.');
}
