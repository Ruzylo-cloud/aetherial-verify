#!/usr/bin/env node
/**
 * Print a holder-concentration report for a real token.
 *
 *   node examples/holders-report.mjs <address> --chain bsc [--from 0] [--chunk 2000] [--max 25]
 *
 * Expect `topHolders` to come back UNKNOWN on any established token: reconstructing balances
 * requires replaying every Transfer since block 0, which public RPC endpoints will not serve
 * within a sane budget. That is the honest answer and this example prints it rather than
 * substituting a recent-window ranking, which would look like a holder list and be a fiction.
 * Raise --from and --max to scan a window; clusters found inside it are still real findings.
 */

import { createEvmAdapter, CHAIN_ENV } from '../src/adapters/evm.mjs';
import { explain } from '../src/sources/index.mjs';
import { checkHolders } from '../src/holders/index.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const address = process.argv[2];
if (!address || address.startsWith('--')) {
  console.error('usage: node examples/holders-report.mjs <tokenAddress> --chain <bsc|base> [--from <block>] [--chunk 2000] [--max 25]');
  console.error(`chains configured via: ${Object.values(CHAIN_ENV).join(', ')}`);
  process.exit(2);
}
const chain = arg('chain', 'bsc');
const adapter = createEvmAdapter({ chain, timeoutMs: 20_000 });

// `--from last:N` scans the most recent N blocks — the pragmatic mode for a public endpoint.
let fromBlock = 0n;
const from = arg('from', '0');
if (from.startsWith('last:')) {
  const head = await adapter.call('eth_blockNumber', []);
  if (!head.ok) { console.error(`could not read the chain head: ${head.error}`); process.exit(1); }
  fromBlock = BigInt(head.result) - BigInt(from.slice(5));
} else {
  fromBlock = BigInt(from);
}

console.log(`aetherial-verify — holders\n  token ${address}\n  chain ${chain} via ${adapter.endpoint}\n  replay from block ${fromBlock}\n`);

const report = await checkHolders(address, {
  chain,
  adapter,
  fromBlock,
  chunkBlocks: BigInt(arg('chunk', '2000')),
  maxChunks: Number(arg('max', '25')),
  topN: Number(arg('top', '10')),
});

console.log(explain(report));

const unknowns = Object.entries(report).filter(([, f]) => f.known === false);
console.log(`\n${Object.keys(report).length - unknowns.length} field(s) established, ${unknowns.length} unknown.`);
if (unknowns.length) console.log(`unknown: ${unknowns.map(([k]) => k).join(', ')} — "concentration unknown" is not "concentration is low".`);
