/**
 * Mint and freeze authority — the two checks Solana can actually answer.
 *
 * On the EVM side, "can this supply be inflated?" is a bytecode heuristic: we look for a
 * selector and are careful to say we cannot tell who may call it. Here the answer is a field
 * in the mint account, set or explicitly revoked, and there is no ambiguity about whether the
 * capability exists. So these checks are allowed to be assertive — and the honesty burden
 * moves to a different place:
 *
 *   - a sourced `mintAuthority: false` means the authority is provably NULL. Supply is fixed.
 *   - `mintAuthority: unknown(...)` means we could not read the account. Those are different
 *     results and this library will never let them render the same way. The whole product is
 *     that distinction.
 *   - `mintAuthority: sourced(true)` names the authority address, and then stops. WHO that
 *     address is — a multisig, a timelock, a burned key, one person's phone — is off-chain
 *     and is not claimed here.
 *
 * Freeze authority is the same shape and is the more surprising finding to most readers: a
 * present freeze authority means any holder's token account can be frozen unilaterally, at
 * any time, with no vote and no delay. Every major regulated stablecoin has one. That is a
 * capability, not a defect, and the note says so rather than letting a reader infer a scam.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { fetchMintAccount } from './account.mjs';
import { TOKEN_2022_PROGRAM_ID } from '../adapters/solana.mjs';

const t22 = (owner) => owner === TOKEN_2022_PROGRAM_ID
  ? ' This is a Token-2022 mint; extensions beyond the base layout (transfer hooks, permanent ' +
    'delegate, transfer fees) are NOT inspected by this check and can grant further control.'
  : '';

/**
 * CHECKS: whether the mint account carries a mint authority (supply can be inflated) or has
 * had it revoked (supply is fixed at the current total).
 * CANNOT determine: who controls the authority, whether it is a multisig or a timelock, or
 * whether it is about to be revoked.
 *
 * @param {string} mint
 * @param {{adapter:object, account?:object}} opts - `account` is a pre-fetched fetchMintAccount result
 * @returns {Promise<{mintAuthority:object}>}
 * @throws {Error} for a missing adapter or malformed mint — programmer errors, not chain facts.
 */
export async function checkSolanaMintAuthority(mint, opts = {}) {
  const acct = opts.account ?? await fetchMintAccount(mint, opts);
  if (!acct.ok) {
    return {
      mintAuthority: unknown(
        `mintAuthority: ${acct.error} — the authority was NOT established. This is not the ` +
        `same as the authority being absent, and must not be read as a fixed supply.`,
        { call: acct.call }
      ),
    };
  }
  const a = acct.info.mintAuthority;
  return {
    mintAuthority: sourced(a !== null, {
      call: acct.call,
      note: a === null
        ? `The mint authority COption is explicitly null in the mint account at slot ` +
          `${acct.slot ?? 'unknown'}. No further tokens can ever be minted by this mint. ` +
          `That is a fact about supply, not about safety: a fixed supply held by three ` +
          `wallets is still concentrated.${t22(acct.owner)}`
        : `Mint authority is ${a}. This address can mint arbitrary additional supply at any ` +
          `time. What this CANNOT tell you is what ${a} actually is — a multisig, a ` +
          `governance timelock, a bridge program, or one hot key. Resolving that is an ` +
          `off-chain question this library does not answer.${t22(acct.owner)}`,
    }),
  };
}

/**
 * CHECKS: whether the mint carries a freeze authority, i.e. whether any holder's token account
 * can be frozen by a single address.
 * CANNOT determine: whether any account is currently frozen (that lives on each token account,
 * not on the mint), or the policy under which the authority would be used.
 */
export async function checkSolanaFreezeAuthority(mint, opts = {}) {
  const acct = opts.account ?? await fetchMintAccount(mint, opts);
  if (!acct.ok) {
    return {
      freezeAuthority: unknown(
        `freezeAuthority: ${acct.error} — whether holders can be frozen was NOT established. ` +
        `Do not read this as "cannot be frozen".`,
        { call: acct.call }
      ),
    };
  }
  const a = acct.info.freezeAuthority;
  return {
    freezeAuthority: sourced(a !== null, {
      call: acct.call,
      note: a === null
        ? `The freeze authority COption is explicitly null. No account holding this token can ` +
          `be frozen. Note this also removes a recovery lever: stolen funds cannot be ` +
          `immobilised either.${t22(acct.owner)}`
        : `Freeze authority is ${a}. That address can freeze ANY holder's token account ` +
          `unilaterally, blocking transfers for that holder with no delay and no vote. Every ` +
          `major regulated stablecoin on Solana has this and uses it for law-enforcement ` +
          `freezes — its presence is a capability finding, not evidence of a scam. This check ` +
          `does NOT tell you whether any account is currently frozen.${t22(acct.owner)}`,
    }),
  };
}

/**
 * CHECKS: total minted supply (base units) and the mint's decimals.
 * CANNOT determine: circulating supply. Tokens sitting in a locked vault, a burn address that
 * is not the SPL burn path, or an unclaimed treasury are all counted here, and no on-chain
 * signal separates them.
 */
export async function checkSolanaSupply(mint, opts = {}) {
  const acct = opts.account ?? await fetchMintAccount(mint, opts);
  if (!acct.ok) {
    const why = `${acct.error}`;
    return {
      supply: unknown(`supply: ${why}`, { call: acct.call }),
      decimals: unknown(`decimals: ${why}`, { call: acct.call }),
    };
  }
  const { supply, decimals } = acct.info;
  return {
    // Serialised as a string deliberately: this is a u64 of base units and JSON has no integer
    // type wide enough to carry it without silently rounding.
    supply: sourced(supply.toString(), {
      call: acct.call,
      note: `Base units, as a decimal string — u64 values exceed IEEE-754 exact range, so this ` +
        `is never handed out as a number. Divide by 10^${decimals} for display units. This is ` +
        `TOTAL minted supply; it is not circulating supply, which no on-chain field reports.`,
    }),
    decimals: sourced(decimals, { call: acct.call }),
  };
}

export { fetchMintAccount };
