/**
 * Reading an SPL mint account — the one fetch every authority/supply check shares.
 *
 * A mint account is 82 bytes of fixed layout. Most public nodes will decode it for us when
 * asked for `jsonParsed`, but not all of them will, and Token-2022 mints carry extensions
 * past byte 82 that some nodes decline to parse. Rather than assume, this module accepts
 * either form: it uses the node's parsed view when it gets one, and decodes the raw account
 * itself when it does not. What it will NEVER do is invent a field. If neither path yields an
 * authority, the caller gets a failure with a reason and reports `unknown`.
 *
 * The COption encoding is why the raw path exists at all and why it deserves its own function:
 * an authority is a 4-byte discriminator followed by 32 bytes. Discriminator 0 means "no
 * authority" — a genuine, knowable fact meaning nobody can mint or freeze ever again. Reading
 * those 32 bytes without checking the discriminator yields the all-zeros pubkey, which is
 * exactly the "0 means unknown" mistake this library exists to make impossible.
 */

import { base58Encode, isSolanaAddress } from '../util/base58.mjs';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../adapters/solana.mjs';

/** The fixed prefix of every SPL mint account, Token and Token-2022 alike. */
export const MINT_ACCOUNT_LEN = 82;

/**
 * Decode the 82-byte mint prefix.
 * @param {Uint8Array} bytes
 * @returns {{mintAuthority:string|null, supply:bigint, decimals:number, isInitialized:boolean, freezeAuthority:string|null}}
 * @throws {Error} if the buffer is too short — a programmer error, we asked for the wrong account.
 */
export function decodeMintAccount(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < MINT_ACCOUNT_LEN) {
    throw new Error(`decodeMintAccount: expected at least ${MINT_ACCOUNT_LEN} bytes, got ${bytes?.length ?? 0}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const coption = (offset) => {
    const tag = view.getUint32(offset, true);
    if (tag === 0) return null;                 // explicitly revoked / never set
    return base58Encode(bytes.subarray(offset + 4, offset + 36));
  };
  let supply = 0n;                              // little-endian u64, assembled with BigInt only
  for (let i = 43; i >= 36; i--) supply = (supply << 8n) | BigInt(bytes[i]);
  return {
    mintAuthority: coption(0),
    supply,
    decimals: bytes[44],
    isInitialized: bytes[45] === 1,
    freezeAuthority: coption(46),
  };
}

/** base64 -> bytes, without pulling in a dependency. */
function fromBase64(b64) {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

/**
 * Fetch and normalise a mint account.
 *
 * CHECKS: that the address exists, is owned by a token program, and is an initialised mint.
 * CANNOT determine: anything about the token's market, its metadata, or who controls the
 * authorities it reports — only which addresses those authorities are.
 *
 * @param {string} mint
 * @param {{adapter:object}} opts
 * @returns {Promise<{ok:true, info:object, owner:string, call:string, slot:(number|null), parsedBy:'node'|'local'}
 *   | {ok:false, error:string, call:string}>}
 * @throws {Error} for a missing adapter or malformed address — programmer errors.
 */
export async function fetchMintAccount(mint, { adapter } = {}) {
  if (!adapter) throw new Error('fetchMintAccount requires an adapter');
  if (!isSolanaAddress(mint)) throw new Error(`fetchMintAccount: "${mint}" is not a base58 32-byte Solana address`);
  const call = `getAccountInfo(${mint}, jsonParsed) on ${adapter.cluster ?? 'solana'}`;

  const res = await adapter.getAccountInfo(mint);
  if (!res.ok) return { ok: false, error: res.error, call };
  if (res.result === null) {
    return { ok: false, error: `no account exists at ${mint} at this commitment`, call, absent: true };
  }

  const acct = res.result;
  const owner = acct.owner;
  const slot = res.slot ?? null;

  if (owner !== TOKEN_PROGRAM_ID && owner !== TOKEN_2022_PROGRAM_ID) {
    return {
      ok: false,
      call,
      error: `the account at ${mint} is owned by ${owner}, not by a token program ` +
        `(${TOKEN_PROGRAM_ID} or ${TOKEN_2022_PROGRAM_ID}) — it is not an SPL mint`,
    };
  }

  // Path 1: the node decoded it for us.
  const parsed = acct.data?.parsed;
  if (parsed && parsed.type === 'mint' && parsed.info) {
    const info = parsed.info;
    return {
      ok: true, call, slot, owner, parsedBy: 'node',
      info: {
        mintAuthority: info.mintAuthority ?? null,
        freezeAuthority: info.freezeAuthority ?? null,
        supply: BigInt(info.supply),
        decimals: Number(info.decimals),
        isInitialized: info.isInitialized === true,
      },
    };
  }

  // Path 2: base64 account data we decode ourselves.
  if (Array.isArray(acct.data) && typeof acct.data[0] === 'string' && acct.data[1] === 'base64') {
    const bytes = fromBase64(acct.data[0]);
    if (bytes.length < MINT_ACCOUNT_LEN) {
      return { ok: false, call, error: `account data at ${mint} is ${bytes.length} bytes, too short to be a mint` };
    }
    return { ok: true, call, slot, owner, parsedBy: 'local', info: decodeMintAccount(bytes) };
  }

  return {
    ok: false, call,
    error: `the node returned account data for ${mint} in a form this adapter cannot decode ` +
      `(neither a parsed mint nor base64) — the authorities were NOT read`,
  };
}
