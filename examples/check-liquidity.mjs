#!/usr/bin/env node
/**
 * Runnable demonstration of the liquidity and holder checks.
 *
 *   node examples/check-liquidity.mjs                 # offline, committed fixtures
 *   node examples/check-liquidity.mjs <token> <chain> <rpcUrl>
 *
 * With no arguments it runs against the synthetic fixtures in test/fixtures, so it works
 * with no network and no API key. The point of the output is the UNKNOWN lines: this library
 * is built so that "we could not check that" never renders as a zero.
 */

import { checkLiquidity } from '../src/liquidity/index.mjs';
import { checkHolders } from '../src/holders/index.mjs';
import { explain, fullyKnown } from '../src/sources/index.mjs';
import { syntheticAdapter } from '../test/fixtures/synthetic.mjs';

const [, , tokenArg, chainArg, rpcUrl] = process.argv;

function heading(text) {
  console.log(`\n\x1b[1m${text}\x1b[0m\n${'-'.repeat(text.length)}`);
}

async function buildAdapter() {
  if (tokenArg && rpcUrl) {
    const { createEvmAdapter } = await import('../src/adapters/evm.mjs');
    return { adapter: createEvmAdapter({ chain: chainArg, rpcUrls: [rpcUrl] }), live: true };
  }
  return { adapter: null, live: false };
}

async function main() {
  const { adapter: liveAdapter, live } = await buildAdapter();

  const token = live ? tokenArg : '0x1111111111111111111111111111111111111111';
  const chain = live ? chainArg : 'ethereum';

  console.log(`aetherial-verify — ${live ? 'LIVE' : 'OFFLINE FIXTURE'} run`);
  console.log(`token: ${token}`);
  console.log(`chain: ${chain}`);
  if (!live) console.log('source: test/fixtures/liquidity-healthy.json + holders-sybil.json');

  // ---- liquidity ----------------------------------------------------------
  const liq = await checkLiquidity(token, {
    chain,
    adapter: live ? liveAdapter : syntheticAdapter('liquidity-healthy'),
    sellFractionOfPool: 0.01,
    // quotePriceUsd is deliberately omitted so the USD figures demonstrate an honest gap
    // rather than an invented number.
  });

  heading('LIQUIDITY');
  console.log(explain(liq, { indent: '  ' }));

  if (liq.sellImpact.known) {
    heading('SELL SLIPPAGE CURVE (computed from real reserves)');
    console.log('  sell % of pool | slippage');
    for (const p of liq.sellImpact.value.curve) {
      const pct = `${(p.sellFractionOfPool * 100).toFixed(1)}%`.padStart(14);
      console.log(`  ${pct} | ${p.slippagePercent === null ? 'unknown' : p.slippagePercent.toFixed(2) + '%'}`);
    }
    console.log(`\n  assumptions: ${liq.sellImpact.note ?? liq.sellImpact.call}`);
  }

  // ---- holders ------------------------------------------------------------
  const hold = await checkHolders(token, {
    chain,
    adapter: live ? liveAdapter : syntheticAdapter('holders-sybil'),
    topN: 20,
  });

  heading('HOLDERS');
  console.log(explain(hold, { indent: '  ' }));

  if (hold.fundingClusters.known) {
    const f = hold.fundingClusters.value;
    heading('FUNDING CLUSTERS (one hop)');
    if (f.clusterCount === 0) {
      console.log('  no top holder shares a first funder with another top holder');
    } else {
      for (const c of f.clusters) {
        console.log(`  ${c.memberCount} wallets funded by ${c.funder} — combined ${(c.combinedShareOfCirculating * 100).toFixed(2)}% of circulating`);
      }
      console.log(`\n  ${f.topHoldersWithNoObservedFunder} top holders had no observed funder in range (unknown, not absent)`);
      console.log(`  effective independent holders among the top ${hold.concentration.value.topN}: ${f.effectiveHolderCount}`);
    }
  }

  // ---- the honest summary --------------------------------------------------
  const all = { ...liq, ...hold };
  const unknowns = Object.entries(all).filter(([, f]) => !f.known);
  heading('WHAT THIS RUN DID NOT ESTABLISH');
  if (unknowns.length === 0) {
    console.log('  every field was established from chain data');
  } else {
    for (const [k, f] of unknowns) console.log(`  ${k}: ${f.reason}`);
  }
  console.log(`\ncomplete: ${fullyKnown(...Object.values(all)) ? 'yes' : `no — ${unknowns.length}/${Object.keys(all).length} fields unknown`}`);
}

main().catch((err) => {
  // The library itself never throws; this guard is for argument/import mistakes.
  console.error('example failed:', err?.message ?? err);
  process.exitCode = 1;
});
