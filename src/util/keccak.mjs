/**
 * Minimal keccak-256 (the pre-NIST padding used by Ethereum).
 *
 * Node's built-in `sha3-256` is NOT keccak-256 — the padding byte differs (0x06 vs 0x01) —
 * so a self-contained implementation is required to stay at zero dependencies.
 *
 * What it does: hashes bytes with keccak-f[1600], rate 1088 bits.
 * What it cannot do: it is not constant-time and is not intended for secret material.
 * It is used here only for public data — function selectors and event topics.
 */

const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const ROT = [
  0n, 1n, 62n, 28n, 27n,
  36n, 44n, 6n, 55n, 20n,
  3n, 10n, 43n, 25n, 39n,
  41n, 45n, 15n, 21n, 8n,
  18n, 2n, 61n, 56n, 14n,
];

const MASK = (1n << 64n) - 1n;
const rotl = (x, n) => n === 0n ? x : ((x << n) | (x >> (64n - n))) & MASK;

function keccakF(a) {
  for (let round = 0; round < 24; round++) {
    // theta
    const c = new Array(5);
    for (let x = 0; x < 5; x++) c[x] = a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) a[x + y] ^= d;
    }
    // rho + pi
    const b = new Array(25).fill(0n);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(a[x + 5 * y], ROT[x + 5 * y]);
      }
    }
    // chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        a[x + y] = b[x + y] ^ ((~b[((x + 1) % 5) + y] & MASK) & b[((x + 2) % 5) + y]);
      }
    }
    // iota
    a[0] ^= RC[round];
  }
  return a;
}

/** keccak-256 of a byte array. Returns a 32-byte Uint8Array. */
export function keccak256(bytes) {
  const rate = 136; // 1088 bits
  const input = Uint8Array.from(bytes);
  const padLen = rate - (input.length % rate);
  const padded = new Uint8Array(input.length + padLen);
  padded.set(input);
  padded[input.length] |= 0x01;
  padded[padded.length - 1] |= 0x80;

  let state = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]);
      state[i] ^= lane;
    }
    state = keccakF(state);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i];
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}

/** keccak-256 of a UTF-8 string, as a 0x-prefixed hex string. */
export function keccak256Utf8(str) {
  const bytes = keccak256(new TextEncoder().encode(str));
  return '0x' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 4-byte function selector for a canonical signature, e.g. `getReserves()`. */
export function selector(signature) {
  return keccak256Utf8(signature).slice(0, 10);
}

/** 32-byte event topic for a canonical signature, e.g. `Transfer(address,address,uint256)`. */
export function eventTopic(signature) {
  return keccak256Utf8(signature);
}
