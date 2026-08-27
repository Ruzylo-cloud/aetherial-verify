/**
 * Replay adapter — serves RECORDED mainnet JSON-RPC responses from test/fixtures/*.json.
 *
 * Fixtures were captured from public mainnet endpoints (see each file's `_meta.source` and
 * `_meta.recordedAt`) by tools/record-fixtures.mjs. Tests therefore run offline and
 * deterministically in CI while still asserting against real, unmodified chain data.
 *
 * CHECKS: nothing. It is a transport stub with the same shape as createEvmAdapter().
 * CANNOT determine: anything live. A fixture is a photograph of one block; a contract that
 * is upgraded after `recordedAt` will not be reflected here. Re-record to refresh.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export function loadFixture(name) {
  return JSON.parse(readFileSync(join(HERE, `${name}.json`), 'utf8'));
}

/**
 * @param {string} name fixture basename, e.g. "bsc-usdt"
 * @param {{onMiss?: 'error'|'unknown'}} [opts] behaviour when a call was not recorded.
 */
export function replayAdapter(name, { onMiss = 'error' } = {}) {
  const fx = loadFixture(name);
  const miss = (key) => {
    if (onMiss === 'error') throw new Error(`fixture ${name} has no recorded response for ${key}`);
    return { ok: false, error: `not recorded in fixture ${name}: ${key}` };
  };
  const get = (key) => (key in fx.responses ? fx.responses[key] : miss(key));
  return {
    chain: fx._meta.chain,
    endpoint: `fixture:${name}`,
    meta: fx._meta,
    call: async (method) => get(method),
    getCode: async () => get('eth_getCode'),
    getStorageAt: async (_addr, slot) => get('eth_getStorageAt:' + String(slot).toLowerCase()),
    ethCall: async (_to, data) => get('eth_call:' + String(data).toLowerCase()),
    getLogs: async () => get('eth_getLogs'),
  };
}

/** An adapter where every call fails — proves failures become unknown(), never false/0. */
export function failingAdapter(chain = 'bsc', error = 'simulated node outage') {
  const fail = async () => ({ ok: false, error });
  return { chain, endpoint: 'fixture:failing', call: fail, getCode: fail, getStorageAt: fail, ethCall: fail, getLogs: fail };
}
