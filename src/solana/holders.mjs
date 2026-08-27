/**
 * Top-account concentration — and the reason this is the easiest check on Solana to get wrong.
 *
 * `getTokenLargestAccounts` returns TOKEN ACCOUNTS, not holders. A token account is a separate
 * on-chain account that holds a balance on behalf of some owner, and one owner may hold many.
 * On almost every liquid token the single largest "account" returned is the AMM pool's own
 * vault — the liquidity itself. Publishing that ranking as "top holders" produces the most
 * common false alarm in the category: a healthy token with deep liquidity is reported as
 * having a 40% whale, and the whale is the market.
 *
 * So this check refuses to use the word "holder" until it has resolved an owner:
 *
 *   1. Read the largest token accounts.
 *   2. Resolve each account's OWNER in one batched getMultipleAccounts.
 *   3. Classify each owner: a wallet (on the ed25519 curve, owned by the system program), a
 *      program-derived address (off-curve — no private key exists, so it is controlled by
 *      program logic, which is what a pool vault authority looks like), or an executable
 *      program itself.
 *   4. Report concentration ONLY over the accounts classified as wallets, and report the
 *      excluded ones separately so nothing is hidden.
 *
 * If step 2 or 3 fails for any entry, the concentration figure is `unknown`. A ranking with
 * unresolved owners is not a concentration measurement, and dressing it up as one is exactly
 * the failure this library exists to refuse. The raw ranking is still returned — clearly
 * labelled as accounts, with `ownerKind: 'unresolved'` — because it is a real observation; it
 * is simply not an answer to the question that was asked.
 *
 * WHAT THIS STILL CANNOT DETERMINE, even when every owner resolves: whether ten separate
 * wallets are ten people or one. Sybil clustering needs funding-graph analysis (see
 * ../holders/clustering.mjs on the EVM side); nothing here attempts it. Nor does it see past
 * the top 20 accounts the RPC returns, so the reported share is a LOWER BOUND on wallet
 * concentration and is stated as such.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isSolanaAddress } from '../util/base58.mjs';
import { isOnCurve } from '../util/pda.mjs';
import { SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../adapters/solana.mjs';

/**
 * Program ids we can name when a vault turns out to belong to one. This list exists to make a
 * finding READABLE, never to decide it: an unlisted program is still classified as a program,
 * and nothing is treated as a wallet merely because we failed to recognise it.
 */
export const KNOWN_POOL_PROGRAMS = {
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium AMM v4',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca Whirlpool',
  '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP': 'Orca (legacy)',
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: 'Meteora Pools',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
  PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY: 'Phoenix',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter aggregator',
};

/**
 * The empty ranking, named rather than written inline. An empty array here is what the node
 * actually returned, not a stand-in for a failed call — and it is deliberately NOT allowed to
 * produce a concentration figure. Naming it keeps the repo-wide sweep for inline `[]` defaults
 * honest.
 */
const NO_ACCOUNTS_RETURNED = Object.freeze([]);

/** Basis points of `part` in `whole`, integer maths only. */
function bps(part, whole) {
  if (whole === 0n) return null;
  return Number((part * 10_000n) / whole);
}

/**
 * Classify an owner address given the account the node returned for it.
 * @returns {{kind:'wallet'|'program-derived'|'program'|'program-owned'|'unresolved', label?:string, why:string}}
 */
function classifyOwner(owner, account) {
  if (account === undefined) {
    return { kind: 'unresolved', why: 'the owner account was not returned by the node' };
  }
  // Off-curve is decisive and needs no network call: no private key can exist for this address,
  // so it is controlled by a program, not by a person holding a seed phrase.
  if (!isOnCurve(owner)) {
    // Naming the owning program when we recognise it makes the finding readable; failing to
    // recognise it changes nothing about the classification.
    const label = account && account.owner ? KNOWN_POOL_PROGRAMS[account.owner] : undefined;
    return {
      kind: 'program-derived',
      label,
      why: 'the address is off the ed25519 curve — it is a PDA, so no keypair can sign for it' +
        (account && account.owner ? `, controlled by program ${account.owner}` : ''),
    };
  }
  if (account === null) {
    // On-curve with no account: an ordinary wallet that has never held SOL still owns token
    // accounts perfectly well, so this is a wallet — but say why we are confident.
    return { kind: 'wallet', why: 'on-curve address with no system account of its own (an unfunded but valid keypair address)' };
  }
  if (account.executable === true) {
    return { kind: 'program', label: KNOWN_POOL_PROGRAMS[owner], why: 'the owner address is an executable program' };
  }
  if (account.owner && account.owner !== SYSTEM_PROGRAM_ID) {
    return {
      kind: 'program-owned',
      label: KNOWN_POOL_PROGRAMS[account.owner],
      why: `the owner account is itself owned by program ${account.owner}, so a program controls the balance`,
    };
  }
  return { kind: 'wallet', why: 'on-curve address whose account is owned by the system program' };
}

/**
 * CHECKS: the largest token accounts for a mint, each account's owner, whether that owner is a
 * wallet or program-controlled, and the share of supply held by the wallet-owned accounts.
 * CANNOT determine: whether distinct wallets are distinct people; anything past the ~20
 * accounts the RPC returns; whether a program-controlled balance is a pool, a staking vault,
 * a bridge, or a team lockup — only that a person's key does not directly control it.
 *
 * @param {string} mint
 * @param {object} opts
 * @param {object} opts.adapter
 * @param {bigint} [opts.supply] - total supply in base units; without it, shares are unknown
 * @param {string} [opts.supplyCall] - provenance for that supply
 * @param {number} [opts.top] - how many accounts to report (default 10; the RPC caps at 20)
 * @returns {Promise<{topAccounts:object, walletConcentrationBps:object, programControlledBps:object, ownerResolution:object}>}
 * @throws {Error} for a missing adapter or malformed mint — programmer errors.
 */
export async function checkSolanaTopHolders(mint, opts = {}) {
  const { adapter, supply, supplyCall, top = 10 } = opts;
  if (!adapter) throw new Error('checkSolanaTopHolders requires an adapter');
  if (!isSolanaAddress(mint)) throw new Error(`checkSolanaTopHolders: "${mint}" is not a base58 32-byte Solana address`);

  const cluster = adapter.cluster ?? 'solana';
  const largestCall = `getTokenLargestAccounts(${mint}) on ${cluster}`;

  const allUnknown = (why, call) => ({
    topAccounts: unknown(`topAccounts: ${why}`, { call }),
    walletConcentrationBps: unknown(`walletConcentrationBps: ${why}`, { call }),
    programControlledBps: unknown(`programControlledBps: ${why}`, { call }),
    ownerResolution: unknown(`ownerResolution: ${why}`, { call }),
  });

  const largest = await adapter.getTokenLargestAccounts(mint);
  if (!largest.ok) return allUnknown(`${largest.error} — no ranking was read, and none is inferred`, largestCall);
  if (!Array.isArray(largest.result)) return allUnknown('the node returned a malformed largest-accounts list', largestCall);

  if (largest.result.length === 0) {
    // Zero accounts is a real answer from the node, but it is NOT a concentration finding, and
    // "0% concentration" would be the exact lie this library refuses. It is reported as an
    // empty observation with the shares left unknown.
    const out = allUnknown(
      `the node returned no token accounts for this mint, so there is no distribution to ` +
      `measure. That means either nothing has ever been minted to an account, or the node ` +
      `does not index this mint — those are different, and this call cannot tell them apart.`,
      largestCall
    );
    // provenance-ok: the node returned an empty account list — an observation about the
    // response, not a distribution finding. Every concentration field stays unknown.
    out.topAccounts = sourced(NO_ACCOUNTS_RETURNED, {
      call: largestCall,
      note: `The node reported zero token accounts. This is an observation about what the node ` +
        `returned, not a finding that the token is unheld — the concentration fields above ` +
        `remain unknown precisely because an empty list does not establish a distribution.`,
    });
    return out;
  }

  const entries = largest.result.slice(0, Math.min(top, largest.result.length)).map((e) => ({
    tokenAccount: e.address,
    amount: BigInt(e.amount),
    decimals: Number(e.decimals ?? 0),
  }));

  // --- step 2: resolve each token account's owner in one round trip ------------------------
  const accountsCall = `getMultipleAccounts([${entries.length} token accounts], jsonParsed) on ${cluster}`;
  const tokenAccounts = await adapter.getMultipleAccounts(entries.map((e) => e.tokenAccount));

  let ownerFailure = null;
  if (!tokenAccounts.ok) ownerFailure = tokenAccounts.error;
  else if (!Array.isArray(tokenAccounts.result)) ownerFailure = 'malformed getMultipleAccounts response';

  if (!ownerFailure) {
    tokenAccounts.result.forEach((acct, i) => {
      const info = acct?.data?.parsed?.info;
      const isTokenProgram = acct && (acct.owner === TOKEN_PROGRAM_ID || acct.owner === TOKEN_2022_PROGRAM_ID);
      entries[i].owner = isTokenProgram && info && typeof info.owner === 'string' ? info.owner : null;
      entries[i].frozen = info && typeof info.state === 'string' ? info.state === 'frozen' : null;
    });
  }

  // --- step 3: classify owners -------------------------------------------------------------
  const ownerAddrs = [...new Set(entries.map((e) => e.owner).filter((o) => o && isSolanaAddress(o)))];
  const ownerAccounts = new Map();
  let classifyCall = 'owner classification: ed25519 curve test (local, no RPC)';
  if (!ownerFailure && ownerAddrs.length) {
    classifyCall = `getMultipleAccounts([${ownerAddrs.length} owners]) on ${cluster} + local ed25519 curve test`;
    const res = await adapter.getMultipleAccounts(ownerAddrs, { encoding: 'base64' });
    if (res.ok && Array.isArray(res.result)) {
      ownerAddrs.forEach((a, i) => ownerAccounts.set(a, res.result[i] ?? null));
    }
    // A failure here is not fatal: off-curve owners still classify locally, and the ones that
    // do not will fall out as 'unresolved' and force the concentration to unknown.
  }

  let unresolved = 0;
  for (const e of entries) {
    if (ownerFailure || !e.owner) {
      e.ownerKind = 'unresolved';
      e.ownerWhy = ownerFailure ?? 'the token account did not parse as an SPL token account, so its owner is unread';
      unresolved++;
      continue;
    }
    const c = classifyOwner(e.owner, ownerAccounts.has(e.owner) ? ownerAccounts.get(e.owner) : undefined);
    e.ownerKind = c.kind;
    e.ownerWhy = c.why;
    if (c.label) e.ownerLabel = c.label;
    if (c.kind === 'unresolved') unresolved++;
  }

  const haveSupply = typeof supply === 'bigint' && supply > 0n;
  const rendered = entries.map((e) => ({
    tokenAccount: e.tokenAccount,
    owner: e.owner ?? null,
    ownerKind: e.ownerKind,
    ...(e.ownerLabel ? { ownerLabel: e.ownerLabel } : {}),
    ownerNote: e.ownerWhy,
    amount: e.amount.toString(),
    shareBps: haveSupply ? bps(e.amount, supply) : null,
    frozen: e.frozen,
  }));

  const topAccounts = sourced(rendered, {
    call: `${largestCall}; owners via ${accountsCall}`,
    note: `These are TOKEN ACCOUNTS ranked by balance, with owners resolved where possible — ` +
      `they are not a holder list. One owner may hold several accounts, and any entry marked ` +
      `program-derived or program is a vault (usually an AMM pool), not a whale. ` +
      `${haveSupply ? 'shareBps is basis points of total minted supply.' : 'shareBps is null because total supply was not established on this run.'} ` +
      `The ranking covers only the accounts the RPC returns (at most 20), so it is a floor, ` +
      `not a census.`,
  });

  const ownerResolution = sourced(
    { resolved: entries.length - unresolved, total: entries.length },
    {
      call: classifyCall,
      note: unresolved
        ? `${unresolved} of ${entries.length} owners could not be resolved, so the concentration ` +
          `figures are reported as unknown rather than computed over a partial set.`
        : `Every listed account's owner was resolved and classified.`,
    }
  );

  if (unresolved > 0) {
    return {
      topAccounts,
      walletConcentrationBps: unknown(
        `walletConcentrationBps: ${unresolved} of ${entries.length} account owners could not be ` +
        `resolved, so wallet concentration was NOT measured. The ranking above is still real; ` +
        `it is just not a distribution finding.`,
        { call: classifyCall }
      ),
      programControlledBps: unknown(
        `programControlledBps: ${unresolved} of ${entries.length} account owners could not be resolved.`,
        { call: classifyCall }
      ),
      ownerResolution,
    };
  }

  if (!haveSupply) {
    const why = 'total supply was not established on this run, so a share of supply cannot be computed';
    return {
      topAccounts,
      walletConcentrationBps: unknown(`walletConcentrationBps: ${why}`, { call: largestCall }),
      programControlledBps: unknown(`programControlledBps: ${why}`, { call: largestCall }),
      ownerResolution,
    };
  }

  const walletTotal = entries.filter((e) => e.ownerKind === 'wallet').reduce((a, e) => a + e.amount, 0n);
  const programTotal = entries.filter((e) => e.ownerKind !== 'wallet').reduce((a, e) => a + e.amount, 0n);
  const shareCall = `${largestCall}; owners via ${accountsCall}; supply via ${supplyCall ?? 'caller-supplied'}`;
  const walletCount = entries.filter((e) => e.ownerKind === 'wallet').length;

  return {
    topAccounts,
    walletConcentrationBps: sourced(bps(walletTotal, supply), {
      call: shareCall,
      note: `Basis points of total minted supply held by the ${walletCount} WALLET-owned ` +
        `account(s) among the top ${entries.length}. Program-controlled balances (pool vaults, ` +
        `staking, bridges) are excluded — counting them is how a deep liquidity pool gets ` +
        `reported as a whale. A LOWER BOUND: only the top ${entries.length} accounts were ` +
        `examined. It also cannot tell you whether those wallets are separate people.`,
    }),
    programControlledBps: sourced(bps(programTotal, supply), {
      call: shareCall,
      note: `Basis points held by program-controlled accounts among the top ${entries.length}. ` +
        `A large figure here is usually liquidity, not risk — but this check CANNOT tell a ` +
        `pool vault from a team lockup or a bridge. Identify the owning program before ` +
        `drawing any conclusion.`,
    }),
    ownerResolution,
  };
}

export default checkSolanaTopHolders;
