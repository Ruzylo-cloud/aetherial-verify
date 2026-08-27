/**
 * Program-derived addresses, and the ed25519 curve test underneath them.
 *
 * Two things in the Solana checks need this, and both are honesty features rather than
 * conveniences:
 *
 * 1. The Metaplex metadata account lives at a PDA of the metadata program. Deriving it
 *    locally means the metadata check reads a specific address we can name in a call string,
 *    instead of trusting an indexer to tell us where a token's name came from.
 *
 * 2. `isOnCurve` separates a real wallet from a program-derived address. Every PDA is chosen
 *    precisely because it is OFF the ed25519 curve, so no private key exists for it. That is
 *    the cheapest sound way to say "this large token account belongs to a program, not to a
 *    person" — which is the difference between reporting a liquidity pool and reporting a whale.
 *
 * Pure JS: node:crypto's sha256 (a runtime builtin, not a dependency) plus BigInt field
 * arithmetic. No floats anywhere — these are 255-bit numbers.
 */

import { createHash } from 'node:crypto';
import { base58Decode, base58Encode } from './base58.mjs';

export const METADATA_PROGRAM_ID = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

const P = (1n << 255n) - 19n;                       // field prime, 2^255 - 19
const D = (-121665n * modInverse(121666n, P)) % P;  // ed25519 curve parameter d
const D_POS = ((D % P) + P) % P;
const SQRT_M1 = modPow(2n, (P - 1n) / 4n, P);       // sqrt(-1) mod p

function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** Fermat inverse. p is prime, so a^(p-2) is a^-1. */
function modInverse(a, p) {
  return modPow(((a % p) + p) % p, p - 2n, p);
}

/**
 * True when a 32-byte public key is a valid point on the ed25519 curve — i.e. a key that a
 * private key could exist for. False means it is program-derived (a PDA) or simply garbage.
 *
 * The test is the standard decompression: recover x from the encoded y and check that a
 * square root of (y^2 - 1)/(d*y^2 + 1) exists in the field.
 *
 * CANNOT determine: whether anybody actually holds the private key, or which program owns a
 * PDA. Off-curve proves only that no keypair can sign for the address.
 *
 * @param {Uint8Array|string} key 32 bytes, or a base58 address
 */
export function isOnCurve(key) {
  const bytes = typeof key === 'string' ? base58Decode(key) : key;
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false;

  // Little-endian y with the top bit stripped (it carries the sign of x).
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const sign = (y >> 255n) & 1n;
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;

  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;             // numerator
  const v = (D_POS * y2 + 1n) % P;         // denominator
  if (v === 0n) return false;

  // x = sqrt(u/v) via the standard candidate (u*v^3)*(u*v^7)^((p-5)/8)
  const v3 = (v * v % P) * v % P;
  const v7 = (v3 * v3 % P) * v % P;
  let x = (u * v3 % P) * modPow(u * v7 % P, (P - 5n) / 8n, P) % P;

  const check = (v * x % P) * x % P;
  if (check === u) { /* correct root */ }
  else if (check === (P - u) % P) x = x * SQRT_M1 % P;
  else return false;

  // x === 0 with sign bit set is the one non-canonical encoding ed25519 rejects.
  if (x === 0n && sign === 1n) return false;
  return true;
}

/** sha256 over concatenated byte chunks. */
function sha256(chunks) {
  const h = createHash('sha256');
  for (const c of chunks) h.update(Buffer.from(c));
  return new Uint8Array(h.digest());
}

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');

/**
 * Solana's findProgramAddress: hash the seeds with the program id and a decreasing bump until
 * the result lands OFF the curve.
 *
 * @param {Array<Uint8Array|string>} seeds  raw bytes; strings are encoded as UTF-8
 * @param {string} programId base58
 * @returns {{address:string, bump:number}}
 * @throws {Error} if no bump produces an off-curve address (cryptographically ~impossible) —
 *   a genuine programmer error rather than a chain fact, so it throws.
 */
export function findProgramAddress(seeds, programId) {
  const enc = new TextEncoder();
  const seedBytes = seeds.map((s) => (typeof s === 'string' ? enc.encode(s) : s instanceof Uint8Array ? s : Uint8Array.from(s)));
  for (const s of seedBytes) if (s.length > 32) throw new Error('findProgramAddress: a seed may be at most 32 bytes');
  const program = base58Decode(programId);

  for (let bump = 255; bump >= 0; bump--) {
    const digest = sha256([...seedBytes, Uint8Array.of(bump), program, PDA_MARKER]);
    if (!isOnCurve(digest)) return { address: base58Encode(digest), bump };
  }
  throw new Error(`findProgramAddress: no off-curve bump for program ${programId}`);
}

/**
 * The Metaplex Token Metadata PDA for a mint: seeds ["metadata", metadataProgram, mint].
 * Deriving it rather than looking it up is why the metadata check can name the exact account
 * it read.
 */
export function metadataPda(mint, programId = METADATA_PROGRAM_ID) {
  return findProgramAddress(['metadata', base58Decode(programId), base58Decode(mint)], programId);
}
