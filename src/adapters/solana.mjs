/**
 * Minimal Solana JSON-RPC adapter. Zero dependencies — global fetch only (node 20+).
 *
 * Same design rule as adapters/evm.mjs, and for the same reason: RPC methods here NEVER throw
 * for a remote failure. They return `{ ok: false, error }` and the caller turns that into
 * `unknown(reason)`. A check that throws gets caught somewhere upstream and turned into a
 * default; a check that returns a typed failure stays visible in the output. Programmer errors
 * (unset env, malformed address, missing adapter) DO throw, because those are bugs in the
 * caller, not facts about the chain.
 *
 * WHY SOLANA IS DIFFERENT FROM THE EVM SIDE, and why that matters to the report:
 *   - Mint and freeze authority are FIELDS in a mint account, not selectors guessed out of
 *     bytecode. On the EVM side "can this be minted?" is a heuristic; here it is a fact. The
 *     checks in ../solana/ are correspondingly more assertive, and are allowed to be.
 *   - Token balances live in token ACCOUNTS, which are owned by wallets or by program-derived
 *     addresses. `getTokenLargestAccounts` therefore does NOT return holders. Anything built
 *     on it has to resolve owners before it may use the word.
 *
 * The adapter also unwraps the `{ context, value }` envelope that the state-reading methods
 * return, because every caller wants `value` and none of them want to re-learn that. The slot
 * from `context` is preserved in the returned object so a call string can name it.
 */

import { unknown } from '../sources/index.mjs';
import { isSolanaAddress } from '../util/base58.mjs';

/** The env var holding the cluster's RPC URL. See .env.example. */
export const SOLANA_RPC_ENV = 'SOLANA_RPC';

/** SPL Token and Token-2022. A mint owned by neither is not an SPL token account at all. */
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';

export { isSolanaAddress };

/**
 * Resolve the RPC URL from the environment.
 * @throws if unset — a configuration bug, not a chain fact.
 */
export function solanaRpcUrl(env = process.env) {
  const url = env[SOLANA_RPC_ENV];
  if (!url) throw new Error(`${SOLANA_RPC_ENV} is not set. Copy .env.example and set a Solana RPC URL.`);
  return url;
}

/**
 * Create a JSON-RPC client for one Solana cluster.
 *
 * CHECKS: nothing by itself — it is transport. It reports what one endpoint said.
 * CANNOT determine: whether that endpoint is honest, in sync, or serving a fork. Every result
 * is "what this node said at this slot", which is why the call strings name the method and,
 * where the node gave one, the slot.
 *
 * @param {object} [opts]
 * @param {string} [opts.url]        - override the env-derived URL (tests, private nodes)
 * @param {string} [opts.cluster]    - label only; appears in call strings
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.retries]    - transport/5xx only, never for RPC errors
 * @param {number} [opts.backoffMs]  - base delay between retries; 0 disables waiting (tests)
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {object} [opts.env]
 */
export function createSolanaAdapter({
  url, cluster = 'solana-mainnet', timeoutMs = 15_000, retries = 2,
  fetchImpl = globalThis.fetch, env = process.env, commitment = 'finalized', backoffMs = 400,
} = {}) {
  const endpoint = url ?? solanaRpcUrl(env);
  if (typeof fetchImpl !== 'function') throw new Error('createSolanaAdapter requires a fetch implementation');
  let nextId = 1;

  /**
   * Exponential backoff between retries. Not a nicety: the default public mainnet endpoint
   * answers 429 under trivial load, and hammering it three times in 5ms turns a recoverable
   * rate limit into a permanent `unknown` in the report. A retry that does not wait is not a
   * retry.
   */
  const pause = (attempt) => (backoffMs > 0
    ? new Promise((r) => setTimeout(r, backoffMs * (2 ** attempt)))
    : Promise.resolve());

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
          // 429 is the public mainnet endpoint's normal state under any load; retry it.
          if (res.status >= 400 && res.status < 500 && res.status !== 429) return { ok: false, error: lastError };
          await pause(attempt);
          continue;
        }
        const body = await res.json();
        // An RPC-level error is normally a definite answer from the node and is not retried.
        // Rate limiting is the exception, and it has to be handled here rather than by HTTP
        // status alone: the public mainnet endpoint returns HTTP 200 with a 429 *inside* the
        // JSON-RPC error body for per-method limits. Treating that as a definite answer would
        // report "we asked and were refused" as though the chain had answered.
        if (body && body.error) {
          const msg = `${method}: RPC error ${body.error.code ?? '?'} ${body.error.message ?? ''}`.trim();
          const rateLimited = body.error.code === 429 || /too many requests|rate.?limit/i.test(String(body.error.message ?? ''));
          if (!rateLimited) return { ok: false, error: msg };
          lastError = msg;
          await pause(attempt);
          continue;
        }
        if (!body || body.result === undefined) return { ok: false, error: `${method}: malformed response (no result)` };
        return { ok: true, result: body.result };
      } catch (err) {
        lastError = `${method}: ${err && err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : String((err && err.message) || err)}`;
      } finally {
        clearTimeout(timer);
      }
      await pause(attempt);
    }
    return { ok: false, error: lastError };
  }

  /**
   * Call a state-reading method and unwrap the `{context:{slot}, value}` envelope.
   *
   * A `value` of null is NOT an error — it is the node telling us the account does not exist.
   * That distinction is load-bearing: "no such account" and "we could not ask" must not collapse
   * into the same result, so the null is passed through as a successful answer and the checks
   * decide what it means.
   */
  async function contextual(method, params) {
    const res = await call(method, params);
    if (!res.ok) return res;
    const r = res.result;
    if (r && typeof r === 'object' && 'value' in r) {
      return { ok: true, result: r.value, slot: r.context?.slot ?? null };
    }
    return { ok: false, error: `${method}: malformed response (no context/value envelope)` };
  }

  /** Guard for arguments that must be public keys. Throws — a bad address is a caller bug. */
  const requireKey = (name, v) => {
    if (!isSolanaAddress(v)) throw new Error(`${name}: "${v}" is not a base58 32-byte Solana address`);
    return v;
  };

  return {
    chain: 'solana',
    cluster,
    endpoint,
    commitment,
    call,

    /**
     * Account data. `encoding: 'jsonParsed'` asks the node to decode known program accounts
     * (mints, token accounts) for us; nodes that cannot will return base64 instead, and the
     * checks must notice rather than assume.
     */
    getAccountInfo: (address, { encoding = 'jsonParsed' } = {}) =>
      contextual('getAccountInfo', [requireKey('getAccountInfo', address), { encoding, commitment }]),

    /** Up to 100 accounts in one round trip — how owner resolution stays affordable. */
    getMultipleAccounts: (addresses, { encoding = 'jsonParsed' } = {}) => {
      if (!Array.isArray(addresses)) throw new Error('getMultipleAccounts requires an array of addresses');
      if (addresses.length > 100) throw new Error('getMultipleAccounts accepts at most 100 addresses per call');
      addresses.forEach((a, i) => requireKey(`getMultipleAccounts[${i}]`, a));
      return contextual('getMultipleAccounts', [addresses, { encoding, commitment }]);
    },

    /** Total supply and decimals of a mint, as strings — never parsed to a float here. */
    getTokenSupply: (mint) =>
      contextual('getTokenSupply', [requireKey('getTokenSupply', mint), { commitment }]),

    /**
     * The 20 largest TOKEN ACCOUNTS for a mint. Not holders. See ../solana/holders.mjs for
     * why the difference is the whole check.
     */
    getTokenLargestAccounts: (mint) =>
      contextual('getTokenLargestAccounts', [requireKey('getTokenLargestAccounts', mint), { commitment }]),

    /**
     * Every account owned by a program, optionally filtered. Expensive, and most public
     * endpoints refuse it outright — which is a legitimate `unknown`, not a failure to handle.
     */
    getProgramAccounts: (programId, config = {}) =>
      call('getProgramAccounts', [requireKey('getProgramAccounts', programId), { encoding: 'jsonParsed', commitment, ...config }]),

    /** Confirmed signatures touching an address, newest first. */
    getSignaturesForAddress: (address, config = {}) =>
      call('getSignaturesForAddress', [requireKey('getSignaturesForAddress', address), { commitment, ...config }]),
  };
}

/** Turn an adapter failure into a provenance-carrying unknown(). Mirrors evm.mjs. */
export function unknownFromSolanaRpc(field, res, callDescription) {
  return unknown(`${field}: ${res.error}`, { call: callDescription });
}

export default createSolanaAdapter;
