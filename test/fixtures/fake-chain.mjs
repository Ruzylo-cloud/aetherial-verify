/**
 * A canned JSON-RPC endpoint, as a `fetchImpl` for createEvmAdapter.
 *
 * Tests must never touch a network: a suite that silently depends on a public RPC is a suite
 * that goes red on someone else's rate limit and teaches the team to ignore red. So instead
 * of recording opaque hex blobs, this builds responses from a small declarative chain state.
 * The encoding path (selectors, word packing) is the library's own, so a test that passes
 * here is testing the same decoder the product uses — while the VALUES stay readable, which
 * is what makes the hand-computed slippage assertions checkable by a reviewer.
 */

import { encodeCall, word, normalizeAddress } from '../../src/util/abi.mjs';
import { selector } from '../../src/util/keccak.mjs';

const sel = (sig) => selector(sig).slice(2);
const okWord = (v) => '0x' + word(v);

/**
 * @param {object} state
 * @param {bigint} [state.blockNumber]
 * @param {Record<string, object>} state.contracts  address -> handler spec, see tests
 * @param {Array} [state.logs] logs returned by eth_getLogs, each carrying `blockNumber`
 * @param {(method:string, params:any[]) => object|null} [state.override] force a failure
 */
export function fakeFetch(state) {
  const contracts = {};
  for (const [addr, spec] of Object.entries(state.contracts ?? {})) contracts[normalizeAddress(addr)] = spec;

  return async function fetchImpl(_url, init) {
    const req = JSON.parse(init.body);
    const { method, params } = req;
    const forced = state.override ? state.override(method, params) : null;
    if (forced) return jsonResponse({ jsonrpc: '2.0', id: req.id, ...forced });

    if (method === 'eth_blockNumber') {
      return jsonResponse({ jsonrpc: '2.0', id: req.id, result: '0x' + (state.blockNumber ?? 1000n).toString(16) });
    }
    if (method === 'eth_getLogs') {
      const f = params[0];
      const from = BigInt(f.fromBlock);
      const to = BigInt(f.toBlock);
      const logs = (state.logs ?? []).filter((l) => {
        const b = BigInt(l.blockNumber);
        return b >= from && b <= to && (!f.address || normalizeAddress(f.address) === normalizeAddress(l.address));
      });
      return jsonResponse({ jsonrpc: '2.0', id: req.id, result: logs });
    }
    if (method === 'eth_call') {
      const to = normalizeAddress(params[0].to);
      const data = String(params[0].data).toLowerCase();
      const spec = contracts[to];
      if (!spec) return jsonResponse({ jsonrpc: '2.0', id: req.id, result: '0x' });
      const result = dispatch(spec, data);
      return jsonResponse({ jsonrpc: '2.0', id: req.id, result: result ?? '0x' });
    }
    return jsonResponse({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `fake chain does not implement ${method}` } });
  };
}

/** Every response the fake understands, keyed by the selector the library will send. */
function dispatch(spec, data) {
  const s = data.slice(2, 10);
  const argWords = data.slice(10).match(/.{64}/g) ?? [];
  const argAddr = (i) => normalizeAddress('0x' + (argWords[i] ?? '').slice(24));

  if (s === sel('decimals()') && spec.decimals !== undefined) return okWord(spec.decimals);
  if (s === sel('totalSupply()') && spec.totalSupply !== undefined) return okWord(spec.totalSupply);
  if (s === sel('token0()') && spec.token0) return okWord(spec.token0.replace(/^0x/, ''));
  if (s === sel('getReserves()') && spec.reserves) {
    return '0x' + word(spec.reserves[0]) + word(spec.reserves[1]) + word(0);
  }
  if (s === sel('balanceOf(address)') && spec.balances) {
    const who = argAddr(0);
    // An address with no entry genuinely holds zero here — the fake is a chain, and a chain
    // does answer zero. Tests that need a FAILED read use `override`, which is the
    // distinction the whole library rests on.
    return okWord(spec.balances[who] ?? 0n);
  }
  if (s === sel('getPair(address,address)') && spec.pairs) {
    const a = argAddr(0); const b = argAddr(1);
    const hit = spec.pairs[`${a}/${b}`] ?? spec.pairs[`${b}/${a}`];
    return okWord((hit ?? '0x0000000000000000000000000000000000000000').replace(/^0x/, ''));
  }
  if (s === sel('getPool(address,address,uint24)') && spec.pools) {
    const a = argAddr(0); const b = argAddr(1);
    const fee = BigInt('0x' + (argWords[2] ?? '0'));
    const hit = spec.pools[`${a}/${b}/${fee}`] ?? spec.pools[`${b}/${a}/${fee}`];
    return okWord((hit ?? '0x0000000000000000000000000000000000000000').replace(/^0x/, ''));
  }
  return '0x';
}

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

/** A fetchImpl where every request fails at the transport layer. */
export function deadNodeFetch(message = 'ECONNREFUSED 127.0.0.1:8545') {
  return async function () { throw new Error(message); };
}

/** Build an ERC-20 Transfer log the way a node would return it. */
export function transferLog({ token, from, to, value, blockNumber, txHash, logIndex = 0 }) {
  return {
    address: token,
    topics: [
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
      '0x' + word(from.replace(/^0x/, '')),
      '0x' + word(to.replace(/^0x/, '')),
    ],
    data: okWord(value),
    blockNumber: '0x' + BigInt(blockNumber).toString(16),
    transactionHash: txHash,
    logIndex: '0x' + logIndex.toString(16),
  };
}

export { encodeCall };
