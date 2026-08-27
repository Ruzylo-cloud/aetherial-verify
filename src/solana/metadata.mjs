/**
 * Metaplex token metadata — name, symbol, and the two authorities that govern them.
 *
 * WHY THIS CHECK IS HERE AT ALL. A Solana mint account holds no name and no symbol. Everything
 * a wallet UI shows you comes from a separate account owned by the Metaplex Token Metadata
 * program, at a PDA derived from the mint. If that account is MUTABLE, the update authority can
 * rewrite the token's name, symbol and image at will — the "USDC" in your wallet can become
 * something else between one block and the next, and every off-chain list keyed on name follows
 * it. This is the Solana analogue of an upgradeable proxy, and it is checked for the same reason.
 *
 * WHY WE DERIVE THE PDA LOCALLY rather than asking an indexer: so the report can name the exact
 * account it read. An indexer's answer is an assertion; a derived address plus a getAccountInfo
 * is a citation.
 *
 * THREE OUTCOMES, ALL DIFFERENT:
 *   - metadata account exists and parses  -> mutability and update authority are sourced facts
 *   - the PDA holds no account            -> sourced: the token has NO Metaplex metadata. That
 *                                            is knowable and worth saying (it is normal for
 *                                            wrapped assets and unusual for a launch).
 *   - the node failed, or the layout did not parse -> unknown, with the reason.
 * Collapsing the middle case into the third would hide a real finding; collapsing the third into
 * the middle would invent one.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { base58Encode, isSolanaAddress } from '../util/base58.mjs';
import { metadataPda, METADATA_PROGRAM_ID } from '../util/pda.mjs';

export { METADATA_PROGRAM_ID };

/**
 * Decode the Token Metadata v1 struct far enough to reach `isMutable`.
 *
 * The layout is borsh: key, updateAuthority, mint, three length-prefixed strings, a u16 fee,
 * an optional creator vector, then the two trailing booleans. There is no shortcut to the
 * booleans — the strings are variable-length — so the whole prefix is walked. Any overrun
 * throws, and the caller turns that into `unknown`: a half-parsed struct must never yield a
 * confident `isMutable: false`.
 *
 * @param {Uint8Array} bytes
 * @returns {{key:number, updateAuthority:string, mint:string, name:string, symbol:string, uri:string,
 *   sellerFeeBasisPoints:number, creators:(Array<object>|null), primarySaleHappened:boolean, isMutable:boolean}}
 * @throws {Error} on truncated or unexpected data.
 */
export function decodeMetadataAccount(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('decodeMetadataAccount: expected bytes');
  let o = 0;
  const need = (n) => { if (o + n > bytes.length) throw new Error(`metadata account truncated at byte ${o} (len ${bytes.length})`); };
  const u8 = () => { need(1); return bytes[o++]; };
  const u16 = () => { need(2); const v = bytes[o] | (bytes[o + 1] << 8); o += 2; return v; };
  const u32 = () => { need(4); const v = (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0; o += 4; return v; };
  const pubkey = () => { need(32); const v = base58Encode(bytes.subarray(o, o + 32)); o += 32; return v; };
  const str = (label) => {
    const len = u32();
    // Metaplex pads its strings to fixed maxima; a length past the buffer means we are not
    // looking at a v1 metadata account and must not pretend otherwise.
    if (len > 1000) throw new Error(`metadata ${label} claims ${len} bytes — not a v1 metadata account`);
    need(len);
    const v = new TextDecoder().decode(bytes.subarray(o, o + len)).replace(/\0+$/, '');
    o += len;
    return v;
  };

  const key = u8();
  const updateAuthority = pubkey();
  const mint = pubkey();
  const name = str('name');
  const symbol = str('symbol');
  const uri = str('uri');
  const sellerFeeBasisPoints = u16();

  let creators = null;
  if (u8() === 1) {
    const n = u32();
    if (n > 64) throw new Error(`metadata creator vector claims ${n} entries — not a v1 metadata account`);
    creators = [];
    for (let i = 0; i < n; i++) {
      const address = pubkey();
      const verified = u8() === 1;
      const share = u8();
      creators.push({ address, verified, share });
    }
  }

  const primarySaleHappened = u8() === 1;
  const isMutable = u8() === 1;
  return { key, updateAuthority, mint, name, symbol, uri, sellerFeeBasisPoints, creators, primarySaleHappened, isMutable };
}

/**
 * CHECKS: whether a Metaplex metadata account exists for the mint, whether it is mutable, and
 * which address holds the update authority.
 * CANNOT determine: whether the URI's off-chain JSON matches what is on chain (it is fetched by
 * nobody here), whether the name is impersonating another token, or what the update authority
 * intends to do.
 *
 * @param {string} mint
 * @param {{adapter:object}} opts
 * @returns {Promise<{metadataAccount:object, metadataMutable:object, updateAuthority:object, tokenName:object, tokenSymbol:object}>}
 * @throws {Error} for a missing adapter or malformed mint.
 */
export async function checkSolanaMetadata(mint, { adapter } = {}) {
  if (!adapter) throw new Error('checkSolanaMetadata requires an adapter');
  if (!isSolanaAddress(mint)) throw new Error(`checkSolanaMetadata: "${mint}" is not a base58 32-byte Solana address`);

  const { address: pda, bump } = metadataPda(mint);
  const derivation = `findProgramAddress(["metadata", ${METADATA_PROGRAM_ID}, ${mint}], ${METADATA_PROGRAM_ID}) = ${pda} (bump ${bump})`;
  const call = `getAccountInfo(${pda}) on ${adapter.cluster ?? 'solana'} — PDA from ${derivation}`;

  const allUnknown = (why) => ({
    metadataAccount: unknown(`metadataAccount: ${why}`, { call }),
    metadataMutable: unknown(`metadataMutable: ${why}`, { call }),
    updateAuthority: unknown(`updateAuthority: ${why}`, { call }),
    tokenName: unknown(`tokenName: ${why}`, { call }),
    tokenSymbol: unknown(`tokenSymbol: ${why}`, { call }),
  });

  const res = await adapter.getAccountInfo(pda, { encoding: 'base64' });
  if (!res.ok) return allUnknown(`${res.error} — mutability was NOT established`);

  if (res.result === null) {
    // A real, useful finding: this token has no Metaplex metadata at all.
    const out = allUnknown(
      `the mint has no Metaplex metadata account, so there is no on-chain name, symbol or ` +
      `update authority to read. Whatever name a wallet shows for this token comes from an ` +
      `off-chain list, not from the chain.`
    );
    // provenance-ok: the derived PDA was queried and no account exists there. Mutability and
    // update authority remain unknown — absence of metadata is not "immutable".
    out.metadataAccount = sourced(null, {
      call,
      note: `No account exists at the derived metadata PDA ${pda}. This is normal for wrapped ` +
        `assets and older mints, and unusual for a recent launch. Because there is no metadata ` +
        `account, mutability and update authority are not merely unread — they do not exist, ` +
        `and are reported as unknown rather than as a reassuring "immutable".`,
    });
    return out;
  }

  const data = res.result.data;
  if (!(Array.isArray(data) && data[1] === 'base64')) {
    return allUnknown(`the node returned metadata account data in an unexpected encoding (${JSON.stringify(data?.[1] ?? typeof data)})`);
  }
  if (res.result.owner !== METADATA_PROGRAM_ID) {
    return allUnknown(`the account at ${pda} is owned by ${res.result.owner}, not the Metaplex metadata program`);
  }

  let meta;
  try {
    meta = decodeMetadataAccount(new Uint8Array(Buffer.from(data[0], 'base64')));
  } catch (err) {
    return allUnknown(`the account at ${pda} did not parse as Token Metadata v1 (${err.message})`);
  }

  return {
    metadataAccount: sourced(pda, { call, note: `Derived locally, not looked up: ${derivation}` }),
    metadataMutable: sourced(meta.isMutable, {
      call,
      note: meta.isMutable
        ? `The metadata is MUTABLE. ${meta.updateAuthority} can rewrite this token's name, ` +
          `symbol and image at any time — the Solana analogue of an upgradeable proxy. A token ` +
          `that looks like a well-known asset in a wallet today can be renamed tomorrow.`
        : `The metadata is immutable: name, symbol and URI are frozen. This says nothing about ` +
          `the mint's own authorities, which are separate fields on a separate account, nor ` +
          `about the off-chain JSON the URI points at, which can still change.`,
    }),
    updateAuthority: sourced(meta.updateAuthority, {
      call,
      note: meta.isMutable
        ? `Holder of the update authority. Meaningful only while metadataMutable is true.`
        : `Recorded on the account, but inert while the metadata is immutable.`,
    }),
    tokenName: sourced(meta.name, {
      call,
      note: `On-chain name. It is NOT unique and it is NOT verified — anyone may mint a token ` +
        `named "USDC". Identity on Solana is the mint address, never the name.`,
    }),
    tokenSymbol: sourced(meta.symbol, { call }),
  };
}
