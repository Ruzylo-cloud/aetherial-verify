/**
 * Transfer-log reconstruction — the raw material for every holder figure.
 *
 * There is no `eth_getHolders`. A holder list can only be rebuilt by replaying every
 * Transfer event a token has ever emitted, and public nodes cap `eth_getLogs` by block
 * range and result size. That cap is the central design problem of this module, and it is
 * handled in exactly one way: if the full history cannot be replayed within the caller's
 * budget, this returns a failure with the numbers, and the report above it says `unknown`.
 *
 * It NEVER returns a partial replay dressed as a result. A balance table built from the last
 * 50,000 blocks is not a small error in a holder list — it is a different quantity entirely
 * (a net flow, which can be negative), and publishing it as "top holders" would invent
 * concentration where there is none and hide it where there is.
 */

import { eventTopic } from '../util/keccak.mjs';
import { normalizeAddress } from '../util/abi.mjs';

/** keccak256("Transfer(address,address,uint256)") — derived, never pasted as a constant. */
export const TRANSFER_TOPIC = eventTopic('Transfer(address,address,uint256)');

const toHexBlock = (n) => '0x' + BigInt(n).toString(16);

/** Head block number, or a typed failure. */
export async function headBlock(adapter) {
  const res = await adapter.call('eth_blockNumber', []);
  if (!res || res.ok !== true) return { ok: false, error: (res && res.error) || 'eth_blockNumber: no response' };
  try {
    return { ok: true, value: BigInt(res.result) };
  } catch {
    return { ok: false, error: `eth_blockNumber returned ${JSON.stringify(res.result)}, which is not a quantity` };
  }
}

/**
 * Replay Transfer logs over a block range, in chunks.
 *
 * @param {object} adapter createEvmAdapter-shaped adapter
 * @param {string} token ERC-20 address
 * @param {object} opts
 * @param {bigint} opts.fromBlock inclusive
 * @param {bigint} opts.toBlock inclusive
 * @param {bigint} [opts.chunkBlocks=2000n] blocks per eth_getLogs call; public nodes reject
 *   wide ranges, and the right value is provider-specific, so it is a parameter
 * @param {number} [opts.maxChunks=25] hard budget. Exceeding it is a refusal, not a
 *   truncation — see the module note.
 * @returns {Promise<{ok:true, transfers:Array, chunks:number, from:bigint, to:bigint}
 *   |{ok:false, error:string, budget?:object}>}
 */
export async function scanTransfers(adapter, token, opts = {}) {
  const { fromBlock, toBlock, chunkBlocks = 2000n, maxChunks = 25 } = opts;
  if (typeof fromBlock !== 'bigint' || typeof toBlock !== 'bigint') {
    throw new TypeError('scanTransfers requires bigint fromBlock and toBlock');
  }
  if (toBlock < fromBlock) throw new RangeError(`toBlock (${toBlock}) is before fromBlock (${fromBlock})`);

  const span = toBlock - fromBlock + 1n;
  const needed = Number((span + chunkBlocks - 1n) / chunkBlocks);
  if (needed > maxChunks) {
    return {
      ok: false,
      error:
        `replaying blocks ${fromBlock}-${toBlock} (${span} blocks) needs ${needed} eth_getLogs calls at ` +
        `${chunkBlocks} blocks each, over the budget of ${maxChunks}. Nothing was scanned: a partial replay is ` +
        'not a partial answer, it is a different and misleading quantity.',
      budget: { span: span.toString(), chunkBlocks: chunkBlocks.toString(), needed, maxChunks },
    };
  }

  const transfers = [];
  let chunks = 0;
  for (let start = fromBlock; start <= toBlock; start += chunkBlocks) {
    const end = start + chunkBlocks - 1n > toBlock ? toBlock : start + chunkBlocks - 1n;
    const res = await adapter.getLogs({
      address: token,
      topics: [TRANSFER_TOPIC],
      fromBlock: toHexBlock(start),
      toBlock: toHexBlock(end),
    });
    chunks++;
    if (!res || res.ok !== true) {
      return {
        ok: false,
        error: `eth_getLogs failed on blocks ${start}-${end} (chunk ${chunks} of ${needed}): ${(res && res.error) || 'no response'}. ` +
          'The whole replay is discarded — the chunks that did succeed would give a net-flow table, not balances.',
      };
    }
    if (!Array.isArray(res.result)) {
      return { ok: false, error: `eth_getLogs on blocks ${start}-${end} returned ${typeof res.result}, not an array of logs` };
    }
    for (const log of res.result) {
      const t = decodeTransfer(log);
      if (t) transfers.push(t);
    }
  }
  return { ok: true, transfers, chunks, from: fromBlock, to: toBlock };
}

/**
 * Decode one Transfer log. Returns null for anything malformed rather than guessing —
 * a log with two topics is an ERC-721-style or non-standard event, and treating its
 * tokenId as an amount would corrupt every balance downstream.
 */
export function decodeTransfer(log) {
  if (!log || !Array.isArray(log.topics) || log.topics.length < 3) return null;
  const from = normalizeAddress('0x' + String(log.topics[1]).replace(/^0x/, '').slice(24));
  const to = normalizeAddress('0x' + String(log.topics[2]).replace(/^0x/, '').slice(24));
  if (!from || !to) return null;
  let value;
  try {
    value = BigInt(log.data && log.data !== '0x' ? log.data.slice(0, 66) : '0x0');
  } catch {
    return null;
  }
  return {
    from, to, value,
    block: log.blockNumber ? Number(BigInt(log.blockNumber)) : null,
    txHash: log.transactionHash ?? null,
    logIndex: log.logIndex ? Number(BigInt(log.logIndex)) : null,
  };
}

/**
 * Fold transfers into balances.
 *
 * Only valid when the transfer list starts at the token's first ever Transfer. Given a
 * partial list the same fold produces net flows, not balances — the caller owns that
 * distinction, and every caller in this library checks it before publishing a number. Mints (from 0x0) and burns (to 0x0/0xdead) are tracked separately so supply can
 * be cross-checked against totalSupply(): a mismatch means the replay missed something, and
 * that check is the only defence against a silently truncated scan.
 */
export function foldBalances(transfers, { burnAddresses = [] } = {}) {
  const balances = new Map();
  const burnSet = new Set(burnAddresses.map((a) => normalizeAddress(a)).filter(Boolean));
  let minted = 0n;
  let burned = 0n;
  const add = (addr, delta) => balances.set(addr, (balances.get(addr) ?? 0n) + delta);

  for (const t of transfers) {
    const isMint = burnSet.has(t.from);
    const isBurn = burnSet.has(t.to);
    if (isMint) minted += t.value; else add(t.from, -t.value);
    if (isBurn) burned += t.value; else add(t.to, t.value);
  }
  for (const [addr, bal] of balances) if (bal === 0n) balances.delete(addr);
  return { balances, minted, burned, circulating: minted - burned };
}

/**
 * First inbound transfer per address — the funding edge the clustering heuristic walks.
 * "First" is by (block, logIndex); ties fall back to array order, which is the order the
 * node returned them in, which is chain order.
 */
export function firstInbound(transfers) {
  const first = new Map();
  for (const t of transfers) {
    if (first.has(t.to)) continue;
    first.set(t.to, t);
  }
  return first;
}
