/**
 * The package's front door. `package.json` names `src/index.mjs` as `main`, so this is the
 * first line of code anyone evaluating the library actually runs — and for a while it did not
 * exist, which meant `import '@aetherial/verify'` threw before reaching a single check.
 *
 * These tests exist so that failure mode can never ship again, and so the provenance contract
 * is reachable from the entry point rather than only from a deep path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import * as api from '../src/index.mjs';

test('the documented entry point exposes the whole public surface', async () => {
  for (const fn of [
    'checkContract', 'checkLiquidity', 'checkHolders',
    'createEvmAdapter', 'sourced', 'unknown', 'fullyKnown', 'explain',
    'getAmountOut', 'slippageBps', 'scanTransfers', 'clusterByFunder',
  ]) {
    assert.equal(typeof api[fn], 'function', `${fn} must be importable from the package root`);
  }
});

test('the provenance contract is enforced at the entry point, not just documented', () => {
  // `sourced` REFUSES to mint a value with no provenance. If this ever softens into a default,
  // the library's one guarantee becomes a comment.
  assert.throws(() => api.sourced(123), /call/i,
    'sourced() must refuse a value with no call describing how it was obtained');
  assert.throws(() => api.unknown(), /reason/i,
    'unknown() must refuse to exist without a reason');
});

test('unknown is structurally distinguishable from a real zero', () => {
  // The failure this library exists to prevent: "could not read" rendering as "is zero".
  const real = api.sourced(0n, { call: 'eth_call getReserves() on a genuinely empty pool' });
  const nope = api.unknown('reserves: node returned no data', { call: 'eth_call getReserves()' });

  assert.equal(real.known, true);
  assert.equal(nope.known, false);
  assert.notEqual(real.known, nope.known);
  assert.equal(nope.value, null, 'an unknown must never carry a numeric value a caller could read');
  assert.equal(api.fullyKnown(real, nope), false);

  // And they must not render alike to a human either.
  const shown = api.explain({ reserves: nope });
  assert.match(shown, /UNKNOWN/);
  assert.doesNotMatch(shown, /\b0\b/, 'an unknown must never print as a zero');
});

test('a 429 is retried with a delay, and a plain 4xx is not retried at all', async () => {
  // A rate limit is not an answer about the chain, so it must be retried — but retrying it with
  // no delay just earns another one. This is what turned every field `unknown` when the library
  // ran from a Cloudflare Worker's shared egress IP.
  const waits = [];
  let calls = 0;
  const rateLimited = async () => {
    calls++;
    return { ok: false, status: 429, headers: { get: () => null } };
  };
  const a = api.createEvmAdapter({
    chain: 'base', url: 'https://example.invalid', fetchImpl: rateLimited,
    retries: 2, backoffMs: 10, sleep: async (ms) => { waits.push(ms); },
  });
  const res = await a.call('eth_getCode', []);
  assert.equal(res.ok, false);
  assert.match(res.error, /429/);
  assert.equal(calls, 3, 'a 429 must be retried up to the retry limit');
  assert.deepEqual(waits, [10, 20], 'each retry must back off, and back off further each time');

  // A 400 is the node speaking. Retrying it wastes the budget and changes nothing.
  let hard = 0;
  const b = api.createEvmAdapter({
    chain: 'base', url: 'https://example.invalid', retries: 2, backoffMs: 10,
    sleep: async () => { throw new Error('must not sleep on a definite answer'); },
    fetchImpl: async () => { hard++; return { ok: false, status: 400, headers: { get: () => null } }; },
  });
  assert.equal((await b.call('eth_getCode', [])).ok, false);
  assert.equal(hard, 1, 'a definite 4xx must not be retried');
});

test('Retry-After is honoured and capped', async () => {
  const waits = [];
  const a = api.createEvmAdapter({
    chain: 'base', url: 'https://example.invalid', retries: 1, backoffMs: 10,
    sleep: async (ms) => { waits.push(ms); },
    fetchImpl: async () => ({ ok: false, status: 429, headers: { get: (h) => (h === 'retry-after' ? '900' : null) } }),
  });
  await a.call('eth_getCode', []);
  assert.deepEqual(waits, [5000], 'an absurd Retry-After must be capped, not obeyed literally');
});
