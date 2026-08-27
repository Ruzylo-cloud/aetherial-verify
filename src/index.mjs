/**
 * @aetherial/verify — sourced verification primitives for token contracts, liquidity and holders.
 *
 * THE RULE THIS LIBRARY EXISTS TO ENFORCE
 *
 * Every field returned is either `sourced(value, { call, at })` — a value we established, carrying
 * the exact call that produced it and when — or `unknown(reason, { call })`, a first-class result
 * meaning we could not establish it and why.
 *
 * Unknown is never `0`. Never `false`. Never an empty array presented as a finding.
 *
 * That distinction is the whole point. A scanner that reports `0` for "we could not read the
 * reserves" tells a buyer a pool is empty when it may be deep, and a scanner that reports
 * `blacklist: false` after scanning a proxy's dispatcher tells a buyer a regulated stablecoin
 * cannot freeze them. Both are confident, both are wrong, and neither is distinguishable from a
 * real answer once it reaches a screen. Here they are structurally impossible to confuse: callers
 * check `.known` before reading `.value`, or use `fullyKnown(...)`, or print with `explain()`
 * which renders unknowns rather than hiding them.
 *
 * Read a result:
 *
 *   import { checkContract, createEvmAdapter, explain } from '@aetherial/verify';
 *
 *   const adapter = createEvmAdapter({ chain: 'base' });
 *   const report  = await checkContract('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', {
 *     chain: 'base', adapter,
 *   });
 *   console.log(explain(report));
 *
 * Every check is independently callable; `checkContract`, `checkLiquidity` and `checkHolders`
 * simply compose the checks in their area into one report.
 */

// --- the provenance contract — read src/sources/index.mjs before using anything else ---------
export { sourced, unknown, fullyKnown, explain } from './sources/index.mjs';

// --- chain access ----------------------------------------------------------------------------
export { createEvmAdapter, isAddress, rpcUrlFor, unknownFromRpc, ZERO_ADDRESS, CHAIN_ENV }
  from './adapters/evm.mjs';

// --- contract risk ----------------------------------------------------------------------------
export { default as checkContract } from './contract/index.mjs';
export {
  checkMintAuthority, checkFreeze, checkProxy, checkOwnership,
  checkTransferTax, transferTaxHeuristic, simulateHoneypot,
  SIGNATURES, scanSelectors, selectorsFor,
} from './contract/index.mjs';

// --- liquidity ---------------------------------------------------------------------------------
export { default as checkLiquidity } from './liquidity/index.mjs';
export { getAmountOut, slippageBps, readLpDisposition, venuesFor, KNOWN_CHAINS }
  from './liquidity/index.mjs';

// --- holders -----------------------------------------------------------------------------------
export { default as checkHolders } from './holders/index.mjs';
export { scanTransfers, foldBalances, clusterByFunder, TRANSFER_TOPIC }
  from './holders/index.mjs';

// --- solana --------------------------------------------------------------------------------
// Solana's headline checks are not heuristics: mint and freeze authority are fields in a
// fixed-layout account, so `mintAuthority: false` here means the authority was READ and is
// null, and the supply is fixed. Which makes the sourced/unknown distinction load-bearing in a
// way it is not on the EVM side — see src/solana/index.mjs for the full argument.
export { createSolanaAdapter, solanaRpcUrl, unknownFromSolanaRpc, isSolanaAddress,
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, SYSTEM_PROGRAM_ID, SOLANA_RPC_ENV }
  from './adapters/solana.mjs';
export { base58Decode, base58Encode } from './util/base58.mjs';
export { isOnCurve, findProgramAddress, metadataPda } from './util/pda.mjs';
export { default as checkSolanaToken } from './solana/index.mjs';
export {
  checkSolanaMintAuthority, checkSolanaFreezeAuthority, checkSolanaSupply,
  checkSolanaMetadata, checkSolanaTopHolders, fetchMintAccount, decodeMintAccount,
  decodeMetadataAccount, SOLANA_FIELDS, KNOWN_POOL_PROGRAMS, METADATA_PROGRAM_ID,
} from './solana/index.mjs';
