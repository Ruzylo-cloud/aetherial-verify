/**
 * Adapter over the SYNTHETIC fixtures (liquidity-*.json, holders-*.json).
 *
 * These fixtures are hand-constructed, not recorded from mainnet — they encode scenarios that
 * are hard to find on-chain on demand (a token with no pair at all; a sybil funding fan-out
 * with known-exact proportions). Recorded-mainnet fixtures are served by replay.mjs instead.
 *
 * CHECKS: nothing. Transport stub with the `{ok, result}` envelope of createEvmAdapter().
 * CANNOT determine: anything live. Every response is fixed at authoring time.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export function loadSynthetic(name) {
  return JSON.parse(readFileSync(join(HERE, `${name}.json`), 'utf8'));
}

/**
 * @param {string} name fixture basename, e.g. "liquidity-healthy"
 * @returns {object} adapter with ethCall/getLogs/getCode, plus `.fixture` for assertions
 */
export function syntheticAdapter(name) {
  const fx = loadSynthetic(name);
  const calls = fx.calls ?? {};
  const logs = fx.logs ?? [];
  const headBlock = logs.reduce((m, l) => Math.max(m, Number(l.blockNumber ?? 0)), 0) + 1;
  return {
    fixture: fx,
    chain: fx.chain,
    endpoint: `synthetic:${name}`,
    // An unrecorded call is a REVERT, not an error: that is what a node returns when a
    // contract has no such function, and the modules must degrade to unknown() on it.
    ethCall: async (to, data) => {
      const key = `${String(to).toLowerCase()}|${String(data).toLowerCase()}`;
      return key in calls ? { ok: true, result: calls[key] } : { ok: true, result: '0x' };
    },
    getCode: async () => ({ ok: true, result: '0x' }),
    getStorageAt: async () => ({ ok: true, result: '0x' + '0'.repeat(64) }),
    // Raw JSON-RPC form, used by the transfer scanner for eth_blockNumber.
    call: async (method, params = []) => {
      if (method === 'eth_blockNumber') return { ok: true, result: '0x' + BigInt(headBlock).toString(16) };
      if (method === 'eth_call') {
        const [{ to, data }] = params;
        const key = `${String(to).toLowerCase()}|${String(data).toLowerCase()}`;
        return { ok: true, result: key in calls ? calls[key] : '0x' };
      }
      return { ok: false, error: `synthetic fixture does not serve ${method}` };
    },
    // Honours fromBlock/toBlock so a chunked scanner sees the same logs a node would.
    getLogs: async (filter = {}) => {
      const lo = filter.fromBlock === undefined ? 0n : BigInt(filter.fromBlock);
      const hi = filter.toBlock === undefined ? BigInt(headBlock) : BigInt(filter.toBlock);
      return { ok: true, result: logs.filter((l) => {
        const b = BigInt(l.blockNumber ?? 0);
        return b >= lo && b <= hi;
      }) };
    },
  };
}

/** Every call fails — proves failures become unknown(), never false or 0. */
export function failingAdapter(chain = 'ethereum', error = 'simulated node outage') {
  const fail = async () => ({ ok: false, error });
  return { chain, endpoint: 'synthetic:failing', call: fail, ethCall: fail, getCode: fail, getStorageAt: fail, getLogs: fail };
}
