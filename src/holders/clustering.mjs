/**
 * Funding-source clustering — treating wallets funded from one source as one holder.
 *
 * WHY THIS EXISTS
 * A holder count is the easiest number in crypto to manufacture: one script, a thousand
 * fresh addresses, one distribution transaction. The resulting token shows "1,000 holders"
 * on every explorer while a single key controls the float. Clustering by the address that
 * first funded each wallet is what turns that back into the honest number.
 *
 * THE HEURISTIC, precisely
 * For every address that ever received this token, take the counterparty of its FIRST
 * inbound transfer — its funder. Group addresses by funder. A group of more than one is
 * reported as a cluster: those wallets were all seeded, in this token, from one place.
 *
 * FALSE POSITIVES — where this over-merges, stated plainly because the number is worthless
 * without them:
 *  1. Exchange hot wallets. Everyone who withdraws from a CEX shares a funder and is not
 *     one entity. Mitigated by the hub rule below, not eliminated.
 *  2. Airdrop and presale contracts, and multisenders. Same shape as a sybil distribution
 *     and genuinely indistinguishable from it by funding topology alone.
 *  3. The AMM pair itself. Anyone who ever bought was "funded" by the pool. The pair and
 *     router addresses must be excluded, and are, via `excludeAddresses`.
 *  4. Bridges and payment processors.
 * FALSE NEGATIVES — where it under-merges:
 *  5. A sybil operator who funds each wallet from a different intermediate hop defeats it
 *     in one extra transaction. This is a floor on concentration, never a ceiling.
 *  6. Clustering is single-level, not transitive: if A funds B and B funds C1..C5, that is
 *     reported as two clusters, not one entity. Chaining them would compound every false
 *     positive above into a single blob that swallows the whole holder set.
 *  7. Only THIS token's transfers are examined. Wallets funded from one source in native
 *     gas, then bought independently, look unrelated here.
 *
 * THE HUB RULE
 * A funder with more recipients than `hubThreshold` is flagged as a hub rather than merged.
 * That is the exchange/airdrop case: a genuine sybil distributor and a hot wallet look
 * identical, so instead of guessing, hubs are reported SEPARATELY with their recipient count
 * and left out of the clustered holder count. The report shows both numbers and says which
 * is which. Guessing is what we are not doing.
 */

import { normalizeAddress } from '../util/abi.mjs';

/**
 * @param {Map<string, {from:string, txHash:string|null, block:number|null}>} firstInboundByAddress
 * @param {object} opts
 * @param {Iterable<string>} [opts.exclude] addresses never treated as a funder (pairs,
 *   routers, burn sinks, the token itself)
 * @param {number} [opts.hubThreshold=50] recipient count above which a funder is a hub
 * @param {(addr:string)=>boolean} [opts.isHolder] restricts clustering to current holders
 * @returns {{clusters:Array, hubs:Array, excluded:string[], hubThreshold:number}}
 */
export function clusterByFunder(firstInboundByAddress, opts = {}) {
  const { hubThreshold = 50, isHolder } = opts;
  const exclude = new Set([...(opts.exclude ?? [])].map((a) => normalizeAddress(a)).filter(Boolean));

  /** funder -> [{ address, txHash, block }] */
  const byFunder = new Map();
  for (const [address, t] of firstInboundByAddress) {
    if (exclude.has(address)) continue;
    if (isHolder && !isHolder(address)) continue;
    const funder = t.from;
    if (!funder || exclude.has(funder)) continue;
    if (!byFunder.has(funder)) byFunder.set(funder, []);
    byFunder.get(funder).push({ address, txHash: t.txHash, block: t.block });
  }

  const clusters = [];
  const hubs = [];
  for (const [funder, members] of byFunder) {
    if (members.length < 2) continue;
    const record = {
      funder,
      memberCount: members.length,
      // Evidence, not just a count: every claim of "these are one entity" ships with the
      // transactions a reader can open and check.
      members: members.slice(0, 25).map((m) => ({ address: m.address, fundedBy: funder, txHash: m.txHash, block: m.block })),
      membersTruncated: Math.max(0, members.length - 25),
      // Full membership, used to collapse balances. `members` above is the display slice;
      // collapsing from a truncated list would silently under-count a large cluster.
      allMembers: members.map((m) => m.address),
    };
    if (members.length > hubThreshold) hubs.push({ ...record, note: `more than ${hubThreshold} recipients — treated as a distribution hub (exchange, airdrop, bridge) and NOT merged into one holder` });
    else clusters.push(record);
  }
  clusters.sort((a, b) => b.memberCount - a.memberCount);
  hubs.sort((a, b) => b.memberCount - a.memberCount);
  return { clusters, hubs, excluded: [...exclude], hubThreshold };
}

/**
 * Collapse balances by cluster: each cluster's members become one synthetic holder.
 *
 * Hub members are deliberately left as individual holders. Merging them would be the
 * aggressive reading, and this library's bias is toward the claim it can defend.
 */
export function collapseBalances(balances, clusters) {
  const memberOf = new Map();
  for (const c of clusters) {
    for (const m of c.members) memberOf.set(m.address, c.funder);
    // Truncated members still belong to the cluster; re-derive from the full list when the
    // caller passes one. `members` here is the display slice, so cluster collapse uses
    // `allMembers` when present.
    for (const a of c.allMembers ?? []) memberOf.set(a, c.funder);
  }
  const collapsed = new Map();
  for (const [addr, bal] of balances) {
    const key = memberOf.has(addr) ? `cluster:${memberOf.get(addr)}` : addr;
    collapsed.set(key, (collapsed.get(key) ?? 0n) + bal);
  }
  return collapsed;
}
