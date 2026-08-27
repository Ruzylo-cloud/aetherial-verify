/**
 * Simulation plumbing shared by the tax and honeypot checks.
 *
 * WHY THIS EXISTS AT ALL: every check above this one reads static facts — code, storage, a
 * view function. Tax and honeypot behaviour are not static facts. A token can hold no
 * recognisable fee selector and still take 30% on the way out, and the only way to find out
 * is to make the transfer happen and look at what arrived.
 *
 * A plain `eth_call` cannot do that: it executes ONE message and discards the state, so you
 * can observe whether a transfer reverts but never what it delivered. Two remedies exist and
 * this module prefers them in order:
 *
 *   1. `eth_simulateV1` (Geth 1.14+, and its equivalents) runs a LIST of calls with state
 *      carried between them. balanceOf → transfer → balanceOf in one request gives the
 *      received amount directly, with no probe contract and no state overrides. This is the
 *      only path that can MEASURE a tax.
 *   2. Plain `eth_call` with a `from` address. This can only observe revert-or-not, which is
 *      enough for the honeypot signature but tells us nothing about amounts.
 *
 * When neither is available the answer is `unknown`, naming the missing RPC method. It is
 * never "0% tax" and never "not a honeypot". Most free public endpoints do NOT expose
 * eth_simulateV1, so `unknown` is the honest and common outcome — which is the point.
 */

import { selector, eventTopic } from '../util/keccak.mjs';
import { chainConfig } from '../util/chains.mjs';

export const TRANSFER_TOPIC = eventTopic('Transfer(address,address,uint256)');

/** An address that provably holds nothing and belongs to nobody: the simulation's recipient. */
export const SIM_RECIPIENT = '0x00000000000000000000000000000000000f0f0f';

/** ABI-encode `transfer(address,uint256)`. The only encoding this module needs. */
export function encodeTransfer(to, amount) {
  return selector('transfer(address,uint256)') +
    to.toLowerCase().replace(/^0x/, '').padStart(64, '0') +
    BigInt(amount).toString(16).padStart(64, '0');
}

/** ABI-encode `balanceOf(address)`. */
export function encodeBalanceOf(addr) {
  return selector('balanceOf(address)') + addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

/** Decode a single uint256 word. Returns null rather than 0 for anything unparseable. */
export function decodeUint(data) {
  if (typeof data !== 'string') return null;
  const body = data.replace(/^0x/, '');
  if (body.length < 64) return null;
  try { return BigInt('0x' + body.slice(0, 64)); } catch { return null; }
}

/**
 * `eth_call` with an explicit sender. The adapter's own ethCall() omits `from`, and `from` is
 * the entire point here: a honeypot's behaviour depends on who is transferring.
 */
export function callFrom(adapter, { from, to, data, value }, block = 'latest') {
  const tx = { from, to, data };
  if (value !== undefined) tx.value = '0x' + BigInt(value).toString(16);
  return adapter.call('eth_call', [tx, block]);
}

/**
 * Run a sequence of calls with state carried between them via `eth_simulateV1`.
 *
 * `validation: false` is deliberate: we are not testing whether the sender could pay gas, we
 * are testing token logic, and validation failures would mask the revert we came to observe.
 *
 * @returns {{ok:true, results:{status:string,returnData:string,error?:object}[]}|{ok:false,error:string}}
 */
export async function simulateSequence(adapter, calls, block = 'latest') {
  const res = await adapter.call('eth_simulateV1', [
    { blockStateCalls: [{ calls }], validation: false, traceTransfers: false },
    block,
  ]);
  if (!res.ok) return { ok: false, error: res.error };
  const blocks = Array.isArray(res.result) ? res.result : null;
  if (!blocks || !blocks[0] || !Array.isArray(blocks[0].calls)) {
    return { ok: false, error: 'eth_simulateV1: unrecognised response shape' };
  }
  return { ok: true, results: blocks[0].calls };
}

/** True when a per-call simulation entry succeeded. Anything else is a revert or a failure. */
export function callSucceeded(entry) {
  return !!entry && (entry.status === '0x1' || entry.status === 1) && !entry.error;
}

/** Human-readable reason for a failed simulation entry, for use inside unknown()/notes. */
export function failureReason(entry) {
  if (!entry) return 'no result returned for this call';
  if (entry.error) return `${entry.error.message ?? 'reverted'}${entry.error.data ? ` (${entry.error.data})` : ''}`;
  return `status ${entry.status}`;
}

/**
 * Find the V2 pair holding this token's liquidity, so a "sell" has somewhere to sell into.
 *
 * Only the factories registered in util/chains.mjs are queried, and the call string names
 * them: a token whose liquidity lives on a venue absent from that table yields null here,
 * which callers must report as "no pair found on the factories we checked", never as
 * "no liquidity". Callers may also pass a pair address in and skip this entirely.
 *
 * @returns {{ok:true, pair:string, via:string}|{ok:false, error:string, via:string}}
 */
export async function findPair(token, { adapter, chain, block = 'latest' }) {
  const cfg = chainConfig(chain ?? adapter.chain);
  const net = chain ?? adapter.chain ?? 'evm';
  if (!cfg || !cfg.factories.length) {
    return { ok: false, error: `no factory registry for chain "${net}"`, via: 'util/chains.mjs' };
  }
  const tried = [];
  for (const factory of cfg.factories) {
    for (const quote of cfg.quotes) {
      const data = selector('getPair(address,address)') +
        token.toLowerCase().replace(/^0x/, '').padStart(64, '0') +
        quote.address.replace(/^0x/, '').padStart(64, '0');
      const res = await adapter.ethCall(factory.address, data, block);
      tried.push(`${factory.name}/${quote.name}`);
      if (!res.ok) continue;
      const word = String(res.result || '0x');
      if (/^0x0*$/.test(word) || word.length < 66) continue;
      return {
        ok: true,
        pair: '0x' + word.slice(2).padStart(64, '0').slice(24).toLowerCase(),
        via: `eth_call ${factory.name}.getPair(token, ${quote.name}) on ${net}`,
      };
    }
  }
  return {
    ok: false,
    error: `no pair on the factories checked (${tried.join(', ')}) — this is "not found here", not "no liquidity"`,
    via: `eth_call getPair on ${net} factories`,
  };
}

/**
 * Find an address that actually holds the token, to simulate a sell FROM.
 *
 * Recent Transfer recipients are used because they are cheap to obtain and certain to be
 * real holders at the time they received. The window is deliberately small — public nodes
 * cap eth_getLogs ranges hard, and a rejected range must surface as unknown rather than as
 * a silent empty holder set.
 *
 * @returns {{ok:true, holder:string, via:string}|{ok:false, error:string, via:string}}
 */
export async function findRecentHolder(token, { adapter, chain, lookbackBlocks = 200, exclude = [] }) {
  const net = chain ?? adapter.chain ?? 'evm';
  const via = `eth_getLogs Transfer(address,address,uint256) on ${token} over ~${lookbackBlocks} blocks @ ${net}`;
  const head = await adapter.call('eth_blockNumber', []);
  if (!head.ok) return { ok: false, error: head.error, via };
  const to = BigInt(head.result);
  const from = to > BigInt(lookbackBlocks) ? to - BigInt(lookbackBlocks) : 0n;
  const logs = await adapter.getLogs({
    address: token,
    topics: [TRANSFER_TOPIC],
    fromBlock: '0x' + from.toString(16),
    toBlock: '0x' + to.toString(16),
  });
  if (!logs.ok) return { ok: false, error: logs.error, via };
  const skip = new Set(exclude.map((a) => String(a).toLowerCase()));
  const list = Array.isArray(logs.result) ? logs.result : [];
  // Walk newest first: the most recent recipient is the least likely to have moved on.
  for (let i = list.length - 1; i >= 0; i--) {
    const topic = list[i] && list[i].topics && list[i].topics[2];
    if (typeof topic !== 'string' || topic.length !== 66) continue;
    const addr = '0x' + topic.slice(26).toLowerCase();
    if (/^0x0*$/.test(addr) || skip.has(addr)) continue;
    return { ok: true, holder: addr, via };
  }
  return { ok: false, error: `no Transfer recipients in the last ${lookbackBlocks} blocks`, via };
}
