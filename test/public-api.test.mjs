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
