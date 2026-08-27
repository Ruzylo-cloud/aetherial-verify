/**
 * Minimal EVM JSON-RPC adapter. Zero dependencies — global fetch only (node 20+).
 *
 * Design rule: RPC methods here NEVER throw for a remote failure. They return
 * `{ ok: false, error }` and the caller turns that into `unknown(reason)`. A check that
 * throws gets caught somewhere and turned into a default; a check that returns a typed
 * failure stays visible in the output. Programmer errors (bad arguments, unconfigured
 * chain) DO throw, because those are bugs, not facts about the chain.
 */

import { unknown } from '../sources/index.mjs';

/** Chains this adapter knows, and the env var holding each one's RPC URL. */
export const CHAIN_ENV = {
  bsc: 'EVM_RPC_BSC',
  base: 'EVM_RPC_BASE',
};

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** True for a 0x-prefixed 20-byte hex address. Does NOT verify EIP-55 checksum casing. */
export function isAddress(v) {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
}

/**
 * Resolve the RPC URL for a chain from the environment.
 * @throws if the chain is unsupported or its env var is unset — both are configuration bugs.
 */
export function rpcUrlFor(chain, env = process.env) {
  const key = CHAIN_ENV[chain];
  if (!key) throw new Error(`Unsupported chain "${chain}". Known: ${Object.keys(CHAIN_ENV).join(', ')}`);
  const url = env[key];
  if (!url) throw new Error(`${key} is not set. Copy .env.example and set an RPC URL for ${chain}.`);
  return url;
}

/**
 * Create a JSON-RPC client for one chain.
 *
 * CHECKS: nothing by itself — it is transport. It reports what a node told us.
 * CANNOT determine: whether the node is honest, archival, or in sync. Every result is
 * "what this endpoint said at this block", which is why call strings name the method.
 *
 * @param {object} opts
 * @param {string} opts.chain  - key of CHAIN_ENV
 * @param {string} [opts.url]  - override the env-derived URL (tests, custom nodes)
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.retries] - retries for transport/5xx failures only, never for RPC errors
 * @param {typeof fetch} [opts.fetchImpl]
 */
export function createEvmAdapter({ chain, url, timeoutMs = 10_000, retries = 2, fetchImpl = globalThis.fetch, env = process.env, backoffMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!chain) throw new Error('createEvmAdapter requires a chain');
  const endpoint = url ?? rpcUrlFor(chain, env);
  let nextId = 1;

  /**
   * One JSON-RPC round trip.
   * @returns {Promise<{ok:true,result:any}|{ok:false,error:string}>} never throws for remote failure.
   */
  async function call(method, params = []) {
    let lastError = 'unknown transport failure';
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
          signal: controller.signal,
        });
        if (!res.ok) {
          lastError = `${method}: HTTP ${res.status}`;
          // A 4xx other than 429 is the node's definite answer. A 429 is not an answer at all —
          // it says we asked too fast — so it is retried. It must be retried WITH A DELAY:
          // retrying a rate limit immediately earns another rate limit, which is how a shared
          // egress IP (a Worker, CI) turns every field into `unknown` and looks like a chain
          // that would not speak. Honour Retry-After when the node sends one.
          if (res.status >= 400 && res.status < 500 && res.status !== 429) return { ok: false, error: lastError };
          if (attempt < retries) {
            const hinted = Number(res.headers?.get?.('retry-after'));
            const waitMs = Number.isFinite(hinted) && hinted > 0
              ? Math.min(hinted * 1000, 5_000)
              : backoffMs * 2 ** attempt;
            await sleep(waitMs);
          }
          continue;
        }
        const body = await res.json();
        // An RPC-level error is a definite answer from the node: do not retry it.
        if (body && body.error) {
          return { ok: false, error: `${method}: RPC error ${body.error.code ?? '?'} ${body.error.message ?? ''}`.trim() };
        }
        if (!body || body.result === undefined) return { ok: false, error: `${method}: malformed response (no result)` };
        return { ok: true, result: body.result };
      } catch (err) {
        lastError = `${method}: ${err && err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : String(err && err.message || err)}`;
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, error: lastError };
  }

  return {
    chain,
    endpoint,
    call,
    /** Deployed bytecode at an address. "0x" means EOA or not-yet-deployed. */
    getCode: (address, block = 'latest') => call('eth_getCode', [address, block]),
    /** Raw 32-byte storage word at a slot. Used for EIP-1967/1822 proxy slots. */
    getStorageAt: (address, slot, block = 'latest') => call('eth_getStorageAt', [address, slot, block]),
    /** Read-only contract call. `data` is 0x + selector + abi-encoded args. */
    ethCall: (to, data, block = 'latest') => call('eth_call', [{ to, data }, block]),
    /** Log query. Callers must keep ranges small; public nodes cap them hard. */
    getLogs: (filter) => call('eth_getLogs', [filter]),
  };
}

/** Turn an adapter failure into a provenance-carrying unknown(). */
export function unknownFromRpc(field, res, callDescription) {
  return unknown(`${field}: ${res.error}`, { call: callDescription });
}
