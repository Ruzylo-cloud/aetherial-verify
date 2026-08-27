/**
 * Base58 (Bitcoin alphabet) — the encoding every Solana address, signature and program id is
 * written in. Pure JS, no dependencies, because a scanner that pulls in a transitive dependency
 * to decode 32 bytes has traded its whole supply-chain story for a convenience.
 *
 * Design notes:
 *   - Decoding is exact integer arithmetic (BigInt), not floating point. Addresses are 32-byte
 *     numbers; a float would lose them silently, which is the failure mode this library exists
 *     to refuse.
 *   - Leading '1' characters encode leading zero BYTES, not a leading zero digit. Dropping them
 *     produces a 31-byte "address" that still looks plausible, so they are handled explicitly.
 *   - Malformed input THROWS. A bad address is a programmer/user error, not a fact about the
 *     chain, and the adapter contract reserves `{ok:false}` for remote failures only.
 */

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE = 58n;

/** char -> digit value, built once. */
const INDEX = (() => {
  const m = new Map();
  for (let i = 0; i < ALPHABET.length; i++) m.set(ALPHABET[i], BigInt(i));
  return m;
})();

/**
 * Decode a base58 string to bytes.
 * @param {string} str
 * @returns {Uint8Array}
 * @throws {TypeError} on a non-string or a character outside the alphabet.
 */
export function base58Decode(str) {
  if (typeof str !== 'string') throw new TypeError('base58Decode: expected a string');
  if (str.length === 0) return new Uint8Array(0);

  let num = 0n;
  for (const ch of str) {
    const digit = INDEX.get(ch);
    if (digit === undefined) throw new TypeError(`base58Decode: "${ch}" is not a base58 character`);
    num = num * BASE + digit;
  }

  // Big-endian bytes of the accumulated integer.
  const body = [];
  while (num > 0n) {
    body.push(Number(num & 0xffn));
    num >>= 8n;
  }
  body.reverse();

  // Every leading '1' is one leading zero byte. This is the part naive implementations drop.
  let leadingZeros = 0;
  for (const ch of str) { if (ch === '1') leadingZeros++; else break; }

  const out = new Uint8Array(leadingZeros + body.length);
  out.set(body, leadingZeros);
  return out;
}

/**
 * Encode bytes as base58.
 * @param {Uint8Array|number[]} bytes
 * @returns {string}
 */
export function base58Encode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (arr.length === 0) return '';

  let num = 0n;
  for (const b of arr) num = (num << 8n) | BigInt(b);

  let out = '';
  while (num > 0n) {
    out = ALPHABET[Number(num % BASE)] + out;
    num /= BASE;
  }

  let leadingZeros = 0;
  for (const b of arr) { if (b === 0) leadingZeros++; else break; }

  return '1'.repeat(leadingZeros) + out;
}

/**
 * True for a string that decodes to exactly 32 bytes — the shape of every Solana public key.
 *
 * CANNOT determine: whether the key exists on chain, is on the ed25519 curve, or is a mint.
 * It is a syntax check and nothing more.
 */
export function isSolanaAddress(v) {
  if (typeof v !== 'string' || v.length < 32 || v.length > 44) return false;
  try { return base58Decode(v).length === 32; } catch { return false; }
}
