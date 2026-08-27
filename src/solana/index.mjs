/**
 * Solana token checks, composed into one report.
 *
 * Same contract as ../contract/index.mjs: every field is a `sourced()` or an `unknown()` from
 * ../sources/index.mjs, nothing ever reports `false` or `0` to mean "we could not check", and
 * each check in the sibling modules is independently callable. This file's only jobs are to
 * share the single mint-account fetch between the authority and supply checks, hand the
 * established supply to the concentration check so shares can be computed, and merge the fields.
 *
 * HOW THIS REPORT DIFFERS FROM THE EVM ONE, and why that is the interesting part:
 *
 *   The EVM contract report is built almost entirely out of heuristics. "Is there a mint
 *   function?" is answered by looking for a 4-byte selector in bytecode, and the notes spend
 *   most of their words explaining what that does not prove.
 *
 *   Solana's two headline questions are not heuristics. Mint authority and freeze authority are
 *   fields in a fixed-layout account, either set to an address or explicitly null. When this
 *   report says `mintAuthority: false` it means the COption was read and was null: no further
 *   supply can ever be minted. That is a stronger claim than the EVM side can make, and it is
 *   made deliberately.
 *
 *   Which puts the entire honesty burden on ONE distinction: a sourced FALSE — we read the
 *   account and there is no authority — versus `unknown(...)` — we could not read the account.
 *   Those two render differently, compare differently, and never collapse. If a node is down,
 *   every field below is unknown and the report says so; it does not quietly become a
 *   clean bill of health.
 *
 * WHAT THIS REPORT DOES NOT COVER, so nobody mistakes its silence for a finding: liquidity
 * depth and LP lock status, Token-2022 extensions (transfer hooks, permanent delegate,
 * confidential transfers), whether any specific account is currently frozen, sybil clustering
 * across the wallets it lists, and the off-chain JSON a metadata URI points at.
 */

import { sourced, unknown, fullyKnown, explain } from '../sources/index.mjs';
import { isSolanaAddress } from '../util/base58.mjs';
import { fetchMintAccount } from './account.mjs';
import { checkSolanaMintAuthority, checkSolanaFreezeAuthority, checkSolanaSupply } from './authorities.mjs';
import { checkSolanaMetadata } from './metadata.mjs';
import { checkSolanaTopHolders } from './holders.mjs';

export { decodeMintAccount, fetchMintAccount, MINT_ACCOUNT_LEN } from './account.mjs';
export { checkSolanaMintAuthority, checkSolanaFreezeAuthority, checkSolanaSupply } from './authorities.mjs';
export { checkSolanaMetadata, decodeMetadataAccount, METADATA_PROGRAM_ID } from './metadata.mjs';
export { checkSolanaTopHolders, KNOWN_POOL_PROGRAMS } from './holders.mjs';

/**
 * The one established negative in this file, named rather than written inline.
 *
 * When the node answers "there is no account at this address", `isMint` is genuinely false —
 * we asked and the chain said nothing is there. It is written as a named constant so that the
 * repo-wide sweep for inline `false` defaults stays meaningful: anything that greps as a bare
 * literal is a bug, and this one is not one.
 */
const MINT_ACCOUNT_ABSENT = false;

/** The fields a full Solana report always carries, so a caller can assert on the shape. */
export const SOLANA_FIELDS = [
  'mint', 'chain', 'isMint', 'tokenProgram',
  'mintAuthority', 'freezeAuthority', 'supply', 'decimals',
  'metadataAccount', 'metadataMutable', 'updateAuthority', 'tokenName', 'tokenSymbol',
  'topAccounts', 'walletConcentrationBps', 'programControlledBps', 'ownerResolution',
];

/**
 * Run every Solana token check against one mint.
 *
 * CHECKS: that the address is an initialised SPL mint and which token program owns it; mint
 * and freeze authority; total supply and decimals; Metaplex metadata existence, mutability and
 * update authority; and top-account concentration with owners resolved and pool vaults
 * separated from wallets.
 * CANNOT determine: who controls any authority address, liquidity, Token-2022 extension
 * behaviour, sybil identity behind distinct wallets, or a verdict. This library does not score.
 *
 * @param {string} mint
 * @param {object} opts
 * @param {object} opts.adapter - a solana.mjs adapter (required)
 * @param {number} [opts.top]   - how many token accounts to rank (default 10, RPC caps at 20)
 * @param {boolean} [opts.metadata] - set false to skip the metadata PDA fetch
 * @returns {Promise<Record<string, object>>} every field is sourced() or unknown()
 * @throws {Error} for a missing adapter — a programmer error. Chain failures never throw.
 */
export async function checkSolanaToken(mint, opts = {}) {
  const { adapter, top = 10, metadata = true } = opts;
  if (!adapter) throw new Error('checkSolanaToken requires an adapter');
  const cluster = adapter.cluster ?? 'solana-mainnet';

  // A malformed address is a programmer error at every other entry point here. It is tolerated
  // in this one function, for the same reason checkContract tolerates it: this is what a CLI
  // hands raw user input to, and a report of unknowns serves that caller better than a stack
  // trace. Every field still obeys the contract.
  if (!isSolanaAddress(mint)) {
    const reason = `"${mint}" is not a base58 32-byte Solana address`;
    const out = {
      mint: unknown(reason, { call: 'input validation' }),
      chain: sourced('solana', { call: 'caller-supplied' }),
    };
    for (const f of SOLANA_FIELDS.slice(2)) out[f] = unknown(`${f}: ${reason}`, { call: 'input validation' });
    return out;
  }

  const out = {
    mint: sourced(mint, { call: 'caller-supplied' }),
    chain: sourced('solana', { call: `caller-supplied; endpoint ${adapter.endpoint ?? 'unknown'} (${cluster})` }),
  };

  // One fetch, shared by every mint-account-derived field, so none of them can re-fetch and
  // none of them can disagree with `isMint` about what the account was.
  const account = await fetchMintAccount(mint, { adapter });

  if (!account.ok) {
    // `absent` is a knowable fact — the node answered and said there is nothing there — so it
    // is sourced. Any other failure means we could not ask, which is unknown.
    out.isMint = account.absent
      // provenance-ok: the node answered and reported no account at this address; absence is
      // the read fact here, not a default standing in for a call we failed to make.
      ? sourced(MINT_ACCOUNT_ABSENT, {
          call: account.call,
          note: `The node returned no account at ${mint} at this commitment. Nothing exists ` +
            `there to inspect. A mint created after this slot would not appear here.`,
        })
      : unknown(`isMint: ${account.error}`, { call: account.call });
    out.tokenProgram = unknown(`tokenProgram: ${account.error}`, { call: account.call });
  } else {
    out.isMint = sourced(account.info.isInitialized, {
      call: account.call,
      note: `The account is owned by a token program and its mint layout ${account.parsedBy === 'node' ? 'was decoded by the node' : 'was decoded locally from base64, because the node did not parse it'}.`,
    });
    out.tokenProgram = sourced(account.owner, {
      call: account.call,
      note: account.owner === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
        ? `Token-2022. Extensions on this mint (transfer hooks, transfer fees, permanent ` +
          `delegate, confidential transfers) are NOT inspected by any check in this report ` +
          `and can grant control that the authority fields below do not show.`
        : `The original SPL Token program. No extension mechanism exists on this program.`,
    });
  }

  const shared = { adapter, account };
  const [mintAuth, freezeAuth, supplyFields] = await Promise.all([
    checkSolanaMintAuthority(mint, shared),
    checkSolanaFreezeAuthority(mint, shared),
    checkSolanaSupply(mint, shared),
  ]);
  Object.assign(out, mintAuth, freezeAuth, supplyFields);

  // Concentration needs the supply to express a share. Passing the ESTABLISHED value (not a
  // re-read, and not a default) means the share fields are unknown whenever the supply was.
  const holderOpts = {
    adapter, top,
    ...(account.ok ? { supply: account.info.supply, supplyCall: account.call } : {}),
  };

  const [meta, holders] = await Promise.all([
    metadata ? checkSolanaMetadata(mint, { adapter }) : Promise.resolve(null),
    checkSolanaTopHolders(mint, holderOpts),
  ]);

  if (meta) Object.assign(out, meta);
  else {
    const why = 'the metadata check was disabled for this run (metadata: false)';
    for (const f of ['metadataAccount', 'metadataMutable', 'updateAuthority', 'tokenName', 'tokenSymbol']) {
      out[f] = unknown(`${f}: ${why}`, { call: 'not attempted' });
    }
  }
  Object.assign(out, holders);

  return out;
}

/** Convenience re-exports so a consumer of this module never needs two imports. */
export { fullyKnown, explain };

export default checkSolanaToken;
