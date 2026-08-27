/**
 * Blacklist and pause — can a third party stop a holder from moving their tokens?
 *
 * These two live in one module because they are the same question asked twice: pause freezes
 * everyone, a blacklist freezes one address. They stay two FIELDS because the answer differs
 * in kind — "the issuer can halt the market" and "the issuer can confiscate your exit" are
 * not interchangeable findings.
 *
 * Presence is never reported as a verdict. USDC and USDT both blacklist, by design and by
 * regulation. What this module produces is a capability inventory; judging it is the caller's.
 *
 * Where practical the capability is CONFIRMED rather than merely scanned: `paused()` and
 * `isBlacklisted(address)` are views, so we call them. A successful call is much stronger
 * evidence than a selector match, and it is recorded with a different confidence level.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isAddress, ZERO_ADDRESS } from '../adapters/evm.mjs';
import { selector } from '../util/keccak.mjs';
import { SIGNATURES, heuristicField, fetchCode, hasBytecode, isEmptyReturn } from './scan.mjs';

/** ABI-encode a single address argument (no dynamic types needed here). */
function addressArg(addr) {
  return addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

/**
 * CHECKS: pause/blacklist selector presence, plus a live `paused()` read when the contract
 * answers one.
 * CANNOT determine: who holds the pausing key, whether a blacklist is currently populated,
 * or whether transfer restrictions are implemented under names this library has never seen.
 *
 * @param {string} address
 * @param {{adapter:object, chain?:string, block?:string, code?:string, codeCall?:string, probeAddress?:string}} opts
 * @returns {Promise<{pausable:object, pausedNow:object, blacklist:object}>}
 * @throws {Error} for a malformed address — a programmer error, not a chain fact.
 */
export async function checkFreeze(address, opts = {}) {
  if (!isAddress(address)) throw new Error(`checkFreeze: "${address}" is not a 20-byte hex address`);
  const { adapter, chain, block = 'latest', probeAddress = ZERO_ADDRESS, confirm = false } = opts;
  const net = chain ?? adapter?.chain ?? 'evm';

  let code = opts.code;
  let codeCall = opts.codeCall;
  if (code === undefined) {
    if (!adapter) throw new Error('checkFreeze requires an adapter or a `code` string');
    const fetched = await fetchCode(address, opts);
    codeCall = fetched.call;
    if (!fetched.ok) {
      const why = `bytecode unavailable (${fetched.error})`;
      return {
        pausable: unknown(`pausable: ${why}`, { call: fetched.call }),
        pausedNow: unknown(`pausedNow: ${why}`, { call: fetched.call }),
        blacklist: unknown(`blacklist: ${why}`, { call: fetched.call }),
      };
    }
    code = fetched.code;
  }
  codeCall = codeCall ?? `eth_getCode(${address}, ${block}) on ${net}`;

  if (!hasBytecode(code)) {
    const why = `no deployed bytecode at ${address} — nothing to scan`;
    return {
      pausable: unknown(`pausable: ${why}`, { call: codeCall }),
      pausedNow: unknown(`pausedNow: ${why}`, { call: codeCall }),
      blacklist: unknown(`blacklist: ${why}`, { call: codeCall }),
    };
  }

  const scanCall = `bytecode selector scan of ${codeCall}`;
  const out = {
    pausable: heuristicField(code, SIGNATURES.pausable, scanCall,
      'A pause capability is not itself a defect — many legitimate tokens are pausable. ' +
      'It is a fact about who can halt transfers, and this scan does not identify them.'),
    blacklist: heuristicField(code, SIGNATURES.blacklist, scanCall,
      'Regulated stablecoins (USDC, USDT) legitimately carry blacklists. Presence is a ' +
      'capability finding, not a verdict. This scan cannot read the current blacklist ' +
      'membership, and cannot see a restriction enforced inside _beforeTokenTransfer with ' +
      'no external accessor at all.'),
  };

  // --- pausedNow: confirm the capability by exercising it, when the contract exposes a view -
  // Opt-in, because it costs extra round trips per token and a scan-only caller (a batch
  // screener, say) should not pay for them silently. Not attempting a check is itself
  // reported, so the report never looks like the view was called and came back clean.
  const pausedCall = `eth_call paused() [${selector('paused()')}] on ${address} @ ${net}`;
  if (!confirm) {
    out.pausedNow = unknown(
      'pausedNow: live confirmation not attempted (pass `confirm: true`). A bytecode scan ' +
      'cannot tell you the CURRENT pause state, only that a pause mechanism may exist.',
      { call: pausedCall }
    );
    return out;
  }
  if (!adapter) {
    out.pausedNow = unknown(
      'pausedNow: no adapter supplied, so the paused() view was never called. A bytecode ' +
      'scan cannot tell you the CURRENT pause state, only that a pause mechanism may exist.',
      { call: pausedCall }
    );
    return out;
  }
  const pausedRes = await adapter.ethCall(address, selector('paused()'), block);
  if (!pausedRes.ok) {
    out.pausedNow = unknown(
      `pausedNow: paused() not callable (${pausedRes.error}). This is the expected result for ` +
      `a token with no Pausable at all — which is NOT the same fact as "the token is not ` +
      `paused", and is not recorded as one.`,
      { call: pausedCall }
    );
  } else if (isEmptyReturn(pausedRes.result)) {
    out.pausedNow = unknown(
      `pausedNow: paused() returned empty data (${pausedRes.result}). Empty returndata is what ` +
      `a fallback function gives when the selector does not exist; it is not a boolean false.`,
      { call: pausedCall }
    );
  } else {
    const isPaused = !/^0x0*$/.test(String(pausedRes.result));
    out.pausedNow = sourced(isPaused, {
      call: pausedCall,
      note: `paused() answered at block ${block}. This is the state NOW; a pausable token can ` +
        `be paused one block later. Pair it with \`pausable\` — this field alone says nothing ` +
        `about whether the capability exists.`,
    });
  }

  // --- blacklist confirmation: an isBlacklisted-style view that actually answers ------------
  const probes = ['isBlacklisted(address)', 'isBlackListed(address)', 'getBlackListStatus(address)'];
  for (const sig of probes) {
    const data = selector(sig) + addressArg(probeAddress);
    const res = await adapter.ethCall(address, data, block);
    if (res.ok && !isEmptyReturn(res.result)) {
      out.blacklist = sourced(
        {
          detected: true,
          confidence: 'high',
          dispatchedSignatures: [sig],
          weakMatches: out.blacklist.value.weakMatches,
        },
        {
          call: `eth_call ${sig} on ${address} @ ${net} (probe ${probeAddress})`,
          note: `CONFIRMED by call, not by scan: ${sig} answered, so the blacklist surface is ` +
            `real and reachable. This says nothing about WHO can write to it or who is on it.`,
        }
      );
      break;
    }
  }

  return out;
}

export default checkFreeze;
