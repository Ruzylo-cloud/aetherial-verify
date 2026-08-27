/**
 * The smallest ABI codec that covers what this library actually calls.
 *
 * What it does: encodes static calls whose arguments are `address` or `uint256`,
 * and decodes returndata as a sequence of 32-byte words.
 * What it cannot do: dynamic types (string, bytes, arrays), tuples, or structs.
 * Nothing in liquidity/ or holders/ needs them; if a caller does, decode manually.
 */

import { selector } from './keccak.mjs';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const DEAD_ADDRESS = '0x000000000000000000000000000000000000dead';

/** Lowercased, 0x-prefixed. Returns null for anything that is not a 20-byte address. */
export function normalizeAddress(addr) {
  if (typeof addr !== 'string') return null;
  const s = addr.trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(s) ? s : null;
}

/** Left-pad a hex quantity to a 32-byte ABI word (no 0x prefix). */
export function word(value) {
  if (typeof value === 'bigint' || typeof value === 'number') {
    return BigInt(value).toString(16).padStart(64, '0');
  }
  const s = String(value).toLowerCase().replace(/^0x/, '');
  return s.padStart(64, '0');
}

/**
 * Encode a call. `signature` is canonical (`getPair(address,address)`);
 * `args` are addresses (hex strings) or integers (number/bigint).
 */
export function encodeCall(signature, args = []) {
  return selector(signature) + args.map((a) => word(a)).join('');
}

/** Split returndata into 32-byte words as 0x-prefixed hex strings. Empty data -> []. */
export function words(data) {
  if (typeof data !== 'string') return [];
  const body = data.replace(/^0x/, '');
  const out = [];
  for (let i = 0; i + 64 <= body.length; i += 64) out.push('0x' + body.slice(i, i + 64));
  return out;
}

/** Decode one 32-byte word as an unsigned integer. Returns null if absent/malformed. */
export function toUint(hexWord) {
  if (typeof hexWord !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hexWord)) return null;
  try {
    return BigInt(hexWord);
  } catch {
    return null;
  }
}

/** Decode one 32-byte word as an address (low 20 bytes). Returns null if malformed. */
export function toAddress(hexWord) {
  if (typeof hexWord !== 'string') return null;
  const body = hexWord.replace(/^0x/, '').padStart(64, '0');
  if (body.length !== 64) return null;
  return normalizeAddress('0x' + body.slice(24));
}

/** True if `addr` is a recognised burn/null sink. */
export function isBurnAddress(addr) {
  const a = normalizeAddress(addr);
  if (!a) return false;
  return a === ZERO_ADDRESS || a === DEAD_ADDRESS || /^0x0{39}[0-9a-f]$/.test(a);
}

/** Format a raw integer amount with `decimals` places, as a Number (display only). */
export function formatUnits(amount, decimals) {
  if (typeof amount !== 'bigint') return null;
  const d = BigInt(decimals);
  const base = 10n ** d;
  const whole = amount / base;
  const frac = amount % base;
  return Number(whole) + Number(frac) / Number(base);
}
