#!/usr/bin/env node
/**
 * Print a liquidity report for a real token.
 *
 *   node examples/liquidity-report.mjs <address> --chain bsc [--sell 0.01] [--deployer 0x..]
 *
 * Reads EVM_RPC_BSC / EVM_RPC_BASE from the environment (see .env.example). The point of
 * running this against a live token is that the unknown fields are as informative as the
 * known ones: everything this library could not establish says so, in place, with a reason.
 */

import { createEvmAdapter, CHAIN_ENV } from '../src/adapters/evm.mjs';
import { explain } from '../src/sources/index.mjs';
import { checkLiquidity } from '../src/liquidity/index.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const address = process.argv[2];
if (!address || address.startsWith('--')) {
  console.error('usage: node examples/liquidity-report.mjs <tokenAddress> --chain <bsc|base> [--sell 0.01] [--deployer 0x..]');
  console.error(`chains configured via: ${Object.values(CHAIN_ENV).join(', ')}`);
  process.exit(2);
}
const chain = arg('chain', 'bsc');
const sell = Number(arg('sell', '0.01'));

const adapter = createEvmAdapter({ chain, timeoutMs: 20_000 });
console.log(`aetherial-verify — liquidity\n  token ${address}\n  chain ${chain} via ${adapter.endpoint}\n  simulated sell: ${sell * 100}% of the pooled token reserve\n`);

const report = await checkLiquidity(address, {
  chain,
  adapter,
  sellFractionOfPool: sell,
  deployer: arg('deployer', undefined),
});

console.log(explain(report));

const unknowns = Object.entries(report).filter(([, f]) => f.known === false);
console.log(`\n${Object.keys(report).length - unknowns.length} field(s) established, ${unknowns.length} unknown.`);
if (unknowns.length) console.log(`unknown: ${unknowns.map(([k]) => k).join(', ')} — read the reasons above; an unknown is not a clean bill of health.`);
