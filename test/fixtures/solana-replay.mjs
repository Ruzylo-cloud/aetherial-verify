/**
 * Solana fixture transport — a canned `fetchImpl` handed to the REAL createSolanaAdapter.
 *
 * This deliberately stubs one layer lower than the EVM replay adapter does. That one replaces
 * the adapter; this one replaces only `fetch`, so every test exercises the actual JSON-RPC
 * envelope handling, the `{context, value}` unwrapping, the retry policy and the error mapping
 * in src/adapters/solana.mjs. A stub that skips the adapter cannot catch a bug in the adapter.
 *
 * Two kinds of fixture live here:
 *   solana-usdc.json, solana-bonk.json          RECORDED from mainnet (see each `_meta.source`
 *                                               and `_meta.recordedAt`) — real, unmodified data.
 *   solana-holders-*.json                       SYNTHETIC, hand-constructed and labelled as such
 *                                               in `_meta.kind`. They encode distributions with
 *                                               exactly known shares (a 40% pool vault, three
 *                                               wallets) which cannot be found on demand on
 *                                               mainnet, and one deliberately unreadable token
 *                                               account. The keys in them are real ed25519
 *                                               points and a real Raydium PDA; only the balances
 *                                               are invented.
 *
 * CHECKS: nothing. Transport. CANNOT determine: anything live — a fixture is one slot,
 * frozen. A mint whose authority is revoked after `recordedAt` still reads as present here.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export function loadSolanaFixture(name) {
  return JSON.parse(readFileSync(join(HERE, `${name}.json`), 'utf8'));
}

/** The lookup key for one request: method plus its first parameter, arrays joined. */
export function fixtureKey(method, params) {
  const p = params?.[0];
  return `${method}:${Array.isArray(p) ? p.join(',') : String(p ?? '')}`;
}

/**
 * A fetch implementation serving one fixture.
 *
 * A miss returns a JSON-RPC error rather than throwing, because that is what a node does when
 * asked something it will not answer — and the modules must degrade to unknown() on it, not
 * blow up. `calls` records every method seen so a test can assert the batching behaviour.
 */
export function fixtureFetch(name) {
  const fx = loadSolanaFixture(name);
  const calls = [];
  const impl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const key = fixtureKey(body.method, body.params);
    calls.push(key);
    const hit = key in fx.responses ? fx.responses[key] : undefined;
    const payload = hit === undefined
      ? { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: `not recorded in fixture ${name}: ${key}` } }
      : { jsonrpc: '2.0', id: body.id, result: hit };
    return { ok: true, status: 200, json: async () => payload };
  };
  impl.calls = calls;
  impl.meta = fx._meta;
  return impl;
}

/** Every request fails at the transport layer — proves failures become unknown(), never false/0. */
export function deadFetch(message = 'simulated node outage') {
  return async () => { throw new Error(message); };
}

/** Every request returns an HTTP error the adapter must NOT retry past. */
export function httpErrorFetch(status = 403) {
  return async () => ({ ok: false, status, json: async () => ({}) });
}

/** Returns HTTP 200 carrying a JSON-RPC rate-limit error, the public mainnet endpoint's shape. */
export function rateLimitedFetch() {
  let seen = 0;
  const impl = async () => {
    seen++;
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Too many requests for a specific RPC call' } }) };
  };
  impl.count = () => seen;
  return impl;
}
