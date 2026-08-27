/**
 * Holder concentration for an EVM token, rebuilt from Transfer events.
 *
 * Two claims are made here and they are held to different standards.
 *
 *  1. TOP-N CONCENTRATION is only reported when the entire Transfer history was replayed
 *     and the reconstructed supply reconciles with totalSupply(). Anything less is
 *     `unknown` with the exact block range that was and was not covered. "Top holder
 *     concentration unknown" is a useful sentence; "top holder holds 3%" computed from a
 *     recent window is a fabrication, because a window yields net flows, not balances.
 *
 *  2. FUNDING CLUSTERS are reported from whatever range was scanned, because a cluster is a
 *     positive finding: seeing that forty wallets were seeded from one address in the range
 *     we looked at is true regardless of what happened before it. More range can only find
 *     more clusters, so the clustered figure is always a FLOOR on concentration — and it is
 *     labelled as one, every time.
 *
 * Every field is a sourced() or an unknown(). A scan that fails yields unknown, never an
 * empty holder list, because an empty list reads as "nobody holds much" — the precise
 * inversion of the truth in the case that matters.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isAddress } from '../adapters/evm.mjs';
import { normalizeAddress, ZERO_ADDRESS, DEAD_ADDRESS, formatUnits } from '../util/abi.mjs';
import { readUint, readDecimals, discoverV2Pairs } from '../liquidity/pools.mjs';
import { venuesFor } from '../liquidity/venues.mjs';
import { headBlock, scanTransfers, foldBalances, firstInbound, TRANSFER_TOPIC } from './transfers.mjs';
import { clusterByFunder, collapseBalances } from './clustering.mjs';

export { TRANSFER_TOPIC, scanTransfers, foldBalances, firstInbound } from './transfers.mjs';
export { clusterByFunder, collapseBalances } from './clustering.mjs';

const FIELDS = ['scan', 'totalSupply', 'holderCount', 'topHolders', 'concentration', 'fundingClusters', 'clusteredConcentration'];

function allUnknown(reason, meta) {
  const out = {};
  for (const f of FIELDS) out[f] = unknown(reason, meta);
  return out;
}

const share = (part, whole) => (whole === 0n ? null : Number((part * 1_000_000_000n) / whole) / 1e9);

/**
 * @param {string} tokenAddress ERC-20 under scrutiny
 * @param {object} opts
 * @param {string} opts.chain 'bsc' | 'base' | ...
 * @param {object} opts.adapter createEvmAdapter-shaped adapter (injected, so tests need no network)
 * @param {number} [opts.topN=10]
 * @param {bigint} [opts.fromBlock=0n] first block of the replay. Leave at 0 to attempt a
 *   complete history; anything else caps what can be claimed, by design.
 * @param {bigint} [opts.toBlock] defaults to head
 * @param {bigint} [opts.chunkBlocks=2000n] blocks per eth_getLogs call (provider-specific)
 * @param {number} [opts.maxChunks=25] budget; exceeding it produces unknown, not truncation
 * @param {number} [opts.hubThreshold=50] recipients above which a funder is a hub, not a cluster
 * @param {string[]} [opts.exclude] extra addresses to treat as infrastructure
 */
export async function checkHolders(tokenAddress, opts = {}) {
  const {
    chain, adapter, topN = 10, fromBlock = 0n, toBlock,
    chunkBlocks = 2000n, maxChunks = 25, hubThreshold = 50, exclude = [],
  } = opts;
  const at = new Date().toISOString();

  if (!adapter || typeof adapter.getLogs !== 'function' || typeof adapter.ethCall !== 'function') {
    throw new TypeError('checkHolders requires opts.adapter with getLogs() and ethCall() (see createEvmAdapter)');
  }
  if (typeof fromBlock !== 'bigint') throw new TypeError('opts.fromBlock must be a bigint');
  if (toBlock !== undefined && typeof toBlock !== 'bigint') throw new TypeError('opts.toBlock must be a bigint');
  if (!Number.isInteger(topN) || topN < 1) throw new RangeError(`opts.topN must be a positive integer; got ${topN}`);

  if (!isAddress(tokenAddress)) return allUnknown(`not a 20-byte hex address: ${JSON.stringify(tokenAddress)}`, { at });
  const token = normalizeAddress(tokenAddress);

  const out = {};

  // --- supply and decimals -------------------------------------------------------------
  const dec = await readDecimals(adapter, token);
  const supply = await readUint(adapter, token, 'totalSupply()');
  out.totalSupply = supply.ok
    ? sourced(
        { raw: supply.value.toString(), decimals: dec.decimals, formatted: formatUnits(supply.value, dec.decimals) },
        { call: `erc20.totalSupply() on ${token}`, at, note: dec.assumed ? `decimals() failed (${dec.error}); 18 assumed for the formatted value only` : `decimals() read from chain: ${dec.decimals}` }
      )
    : unknown(`totalSupply() could not be read: ${supply.error}. Every share-of-supply figure below depends on it.`, { call: 'erc20.totalSupply()', at });

  // --- range -----------------------------------------------------------------------------
  const head = await headBlock(adapter);
  if (!head.ok) {
    const why = `the chain head is unknown (${head.error}), so no log range could be bounded`;
    for (const f of FIELDS) if (!out[f]) out[f] = unknown(why, { call: 'eth_blockNumber', at });
    return out;
  }
  const to = toBlock ?? head.value;
  const claimsFullHistory = fromBlock === 0n;

  // --- infrastructure addresses excluded from holder and cluster figures -----------------
  // The AMM pair is a holder of enormous size and is not a person; counting it as the top
  // holder would put a "97% concentration" headline on every healthy token. It is reported
  // separately instead of silently dropped.
  const venues = venuesFor(chain);
  const infra = new Set([ZERO_ADDRESS, DEAD_ADDRESS, token, ...exclude.map((a) => normalizeAddress(a)).filter(Boolean)]);
  const knownPairs = [];
  if (venues) {
    const v2 = await discoverV2Pairs(adapter, token, venues);
    for (const p of v2.found) { infra.add(p.pair); knownPairs.push({ pair: p.pair, venue: p.venue, quote: p.quote }); }
  }

  // --- the replay -------------------------------------------------------------------------
  const scan = await scanTransfers(adapter, token, { fromBlock, toBlock: to, chunkBlocks, maxChunks });
  if (!scan.ok) {
    out.scan = unknown(scan.error, { call: `eth_getLogs(Transfer) blocks ${fromBlock}-${to}`, at });
    const why =
      `holder figures require replaying Transfer logs, and the replay did not complete: ${scan.error} ` +
      'No partial figure is substituted. An unknown concentration is not a low concentration.';
    for (const f of FIELDS) if (!out[f]) out[f] = unknown(why, { call: 'eth_getLogs(Transfer)', at });
    return out;
  }

  out.scan = sourced(
    {
      fromBlock: fromBlock.toString(),
      toBlock: to.toString(),
      headBlock: head.value.toString(),
      blocksScanned: (to - fromBlock + 1n).toString(),
      getLogsCalls: scan.chunks,
      transfersFound: scan.transfers.length,
      claimsFullHistory,
      topic: TRANSFER_TOPIC,
      infrastructureExcluded: [...infra],
      knownPairs,
    },
    {
      call: `eth_getLogs(topic0=Transfer) x ${scan.chunks} over blocks ${fromBlock}-${to}`, at,
      note: claimsFullHistory
        ? 'Scanned from block 0, so the replay covers the token\'s whole life — provided every chunk succeeded, which is enforced (any chunk failure discards the run).'
        : `Scanned from block ${fromBlock}, NOT from genesis. Balances cannot be reconstructed from a partial range; only positive findings (clusters seen inside the window) are reported below.`,
    }
  );

  // Only the ZERO address is supply-changing. An ERC-20 `_burn` emits Transfer(from, 0x0)
  // and lowers totalSupply(); a transfer to 0x…dead is an ordinary transfer that leaves
  // totalSupply() untouched. Counting 0x…dead as a burn here would make `minted - burned`
  // fall short of totalSupply() on any token whose holders ever used that sink — which is
  // most of them — and the reconciliation below would then refuse to report holders at all.
  // 0x…dead is still excluded from the RANKING via `infra`: it is not a participant.
  const { balances, minted, burned } = foldBalances(scan.transfers, { burnAddresses: [ZERO_ADDRESS] });

  // --- reconciliation: the one check that catches a silently short scan --------------------
  let reconciles = null;
  let reconcileNote;
  if (supply.ok) {
    const rebuilt = minted - burned;
    reconciles = rebuilt === supply.value;
    reconcileNote = reconciles
      ? `Reconstructed supply (${rebuilt}) equals totalSupply() exactly — the replay is complete.`
      : `Reconstructed supply (mints ${minted} minus burns ${burned} = ${rebuilt}) does NOT equal totalSupply() (${supply.value}). ` +
        'The replay is therefore missing events, or the token mints outside the Transfer event (many rebase and reflection tokens do). Balances are not trustworthy.';
  } else {
    reconcileNote = 'totalSupply() could not be read, so the replay could not be reconciled against it.';
  }

  const holderEntries = [...balances.entries()]
    .filter(([addr, bal]) => bal > 0n && !infra.has(addr))
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));

  const complete = claimsFullHistory && reconciles === true;

  if (!complete) {
    const why =
      (claimsFullHistory
        ? `the replay covered blocks 0-${to} but did not reconcile with totalSupply(). ${reconcileNote}`
        : `the replay covered blocks ${fromBlock}-${to}, not the token's full history, so the fold produces net flows over that window rather than balances.`) +
      ' Reporting a ranking from that would invent a holder list. It is withheld.';
    out.holderCount = unknown(why, { call: 'eth_getLogs(Transfer) replay', at });
    out.topHolders = unknown(why, { call: 'eth_getLogs(Transfer) replay', at });
    out.concentration = unknown(why, { call: 'eth_getLogs(Transfer) replay', at });
  } else {
    const totalHeld = holderEntries.reduce((s, [, b]) => s + b, 0n);
    const denominator = supply.ok ? supply.value : totalHeld;
    const top = holderEntries.slice(0, topN);
    const topSum = top.reduce((s, [, b]) => s + b, 0n);

    out.holderCount = sourced(holderEntries.length, {
      call: 'eth_getLogs(Transfer) replay from block 0', at,
      note: `Addresses with a positive balance, excluding ${infra.size} infrastructure addresses (burn sinks, the token itself, ${knownPairs.length} AMM pairs). This is the RAW count; see clusteredConcentration for what it looks like after wallets sharing a funder are merged.`,
    });
    out.topHolders = sourced(
      top.map(([address, bal], i) => ({
        rank: i + 1, address,
        balanceRaw: bal.toString(),
        balance: formatUnits(bal, dec.decimals),
        shareOfSupply: share(bal, denominator),
      })),
      { call: 'eth_getLogs(Transfer) replay from block 0, folded to balances', at, note: reconcileNote + ' AMM pairs and burn sinks are excluded from the ranking and listed in `scan`.' }
    );
    out.concentration = sourced(
      { topN, topNShareOfSupply: share(topSum, denominator), topNBalanceRaw: topSum.toString(), holderCount: holderEntries.length },
      { call: 'sum of top-N reconstructed balances / totalSupply()', at, note: reconcileNote + ' Shares are of total supply, including any supply sitting in AMM pairs.' }
    );
  }

  // --- clustering ---------------------------------------------------------------------------
  const inbound = firstInbound(scan.transfers);
  const { clusters, hubs } = clusterByFunder(inbound, { exclude: infra, hubThreshold, isHolder: (a) => balances.has(a) });

  const clusterNote = [
    'HEURISTIC: wallets are grouped by the counterparty of their first inbound transfer of this token.',
    `Funders with more than ${hubThreshold} recipients are reported as hubs and are NOT merged — an exchange hot wallet and a sybil distributor look identical from funding topology alone, so the aggressive reading is refused.`,
    'OVER-MERGES on airdrop contracts, multisenders, bridges and presale contracts. UNDER-MERGES on any operator who adds one hop between wallets.',
    claimsFullHistory ? 'Scanned from genesis.' : `Scanned only blocks ${fromBlock}-${to}, so clusters formed earlier are invisible: this is a FLOOR on clustering, never a ceiling.`,
    'Each cluster ships the funding transaction hashes so the claim can be checked independently.',
  ].join(' ');

  out.fundingClusters = sourced(
    {
      clusterCount: clusters.length,
      walletsClustered: clusters.reduce((s, c) => s + c.memberCount, 0),
      hubCount: hubs.length,
      hubThreshold,
      clusters: clusters.slice(0, 20).map(({ allMembers, ...c }) => c),
      hubs: hubs.slice(0, 10).map(({ allMembers, members, ...h }) => ({ ...h, sampleMembers: members.slice(0, 5) })),
    },
    { call: `first-inbound-funder grouping over ${scan.transfers.length} Transfer logs`, at, note: clusterNote }
  );

  if (!complete) {
    out.clusteredConcentration = unknown(
      'the effective holder count after clustering is a share of balances, and balances were not reconstructable ' +
      `(see topHolders). The clusters themselves ARE established and are reported in fundingClusters — ${clusters.length} groups covering ` +
      `${clusters.reduce((s, c) => s + c.memberCount, 0)} wallets — but their share of supply is not.`,
      { call: 'eth_getLogs(Transfer) replay', at }
    );
  } else {
    const collapsed = collapseBalances(balances, clusters);
    const entries = [...collapsed.entries()]
      .filter(([k, b]) => b > 0n && !infra.has(k))
      .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));
    const denominator = supply.ok ? supply.value : entries.reduce((s, [, b]) => s + b, 0n);
    const top = entries.slice(0, topN);
    out.clusteredConcentration = sourced(
      {
        effectiveHolderCount: entries.length,
        rawHolderCount: holderEntries.length,
        topN,
        topNShareOfSupply: share(top.reduce((s, [, b]) => s + b, 0n), denominator),
        topEntities: top.map(([key, bal], i) => ({
          rank: i + 1,
          entity: key,
          isCluster: key.startsWith('cluster:'),
          balanceRaw: bal.toString(),
          balance: formatUnits(bal, dec.decimals),
          shareOfSupply: share(bal, denominator),
        })),
      },
      { call: 'balances collapsed by funding cluster', at, note: clusterNote + ' effectiveHolderCount is a FLOOR-adjusted count: it can only be lower than the raw count, never higher.' }
    );
  }

  return out;
}

export default checkHolders;
