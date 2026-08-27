#!/usr/bin/env node
/**
 * Runnable example: the full contract report for one address, printed with explain().
 *
 *   node examples/contract-report.mjs bsc  0x55d398326f99059fF775485246999027B3197955
 *   node examples/contract-report.mjs base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --simulate
 *
 * Needs EVM_RPC_BSC / EVM_RPC_BASE (see .env.example); with neither set it falls back to the
 * public endpoints those defaults name, which is enough for the static checks. `--simulate`
 * adds the measured transfer tax and the honeypot buy/sell simulation — both of which need a
 * node exposing eth_simulateV1, which most free endpoints do not. When it is missing you will
 * see those two fields print as UNKNOWN naming the missing RPC method. That is the example
 * working, not failing: the alternative — printing "0% tax, not a honeypot" from a node that
 * could not check — is the exact behaviour this library was written to make impossible.
 *
 * WHAT THIS SHOWS: every field naming the call that produced it, and unknowns printing as
 * unknowns. WHAT IT CANNOT SHOW: a verdict. There is deliberately no score.
 */
import { createEvmAdapter, CHAIN_ENV } from '../src/adapters/evm.mjs';
import { checkContract } from '../src/contract/index.mjs';
import { explain, fullyKnown } from '../src/sources/index.mjs';

/** Public fallbacks, so the example runs from a clean checkout with no .env at all. */
const FALLBACK_RPC = {
  bsc: 'https://bsc-dataseed.binance.org',
  base: 'https://mainnet.base.org',
};

const argv = process.argv.slice(2);
const simulate = argv.includes('--simulate');
const [chain, address] = argv.filter((a) => !a.startsWith('--'));

if (!chain || !address) {
  console.error(
    `Usage: node examples/contract-report.mjs <chain> <address> [--simulate]\n` +
    `       chains: ${Object.keys(CHAIN_ENV).join(', ')}`
  );
  process.exit(2);
}

const url = process.env[CHAIN_ENV[chain]] ?? FALLBACK_RPC[chain];
if (!url) {
  console.error(`Unsupported chain "${chain}". Known: ${Object.keys(CHAIN_ENV).join(', ')}`);
  process.exit(2);
}

const adapter = createEvmAdapter({ chain, url });
const report = await checkContract(address, { adapter, chain, simulate });

console.log(`\ncontract report — ${address} on ${chain}`);
console.log(`endpoint: ${adapter.endpoint}${simulate ? '  (with simulations)' : ''}\n`);
console.log(explain(report));

// Notes carry the caveats, and the caveats are the product. Printing them separately keeps
// explain() readable without hiding the part a reader most needs before acting.
console.log('\n--- notes ---');
for (const [key, field] of Object.entries(report)) {
  if (field && field.known && field.note) console.log(`\n${key}: ${field.note}`);
}

const fields = Object.values(report);
const unknowns = fields.filter((f) => f && f.known === false);
console.log(
  `\n${fields.length - unknowns.length}/${fields.length} fields established; ` +
  `${unknowns.length} unknown. fullyKnown = ${fullyKnown(...fields)}`
);
if (unknowns.length) {
  console.log('unknown fields are listed above with the reason each could not be established.');
}
