#!/usr/bin/env node
/**
 * Runnable example: check one token contract and print its provenance report.
 *
 *   node examples/check-contract.mjs bsc  0x55d398326f99059fF775485246999027B3197955
 *   node examples/check-contract.mjs base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
 *   node examples/check-contract.mjs --offline base-usdc     # replay a recorded fixture
 *
 * Live mode needs EVM_RPC_BSC / EVM_RPC_BASE (see .env.example). Offline mode replays the
 * fixtures in test/fixtures and needs no network at all — start there if you just want to
 * see the output shape.
 *
 * WHAT THIS SHOWS: that every field names the call that produced it, and that fields we
 * could not establish print as UNKNOWN with a reason rather than as a reassuring `false`.
 * WHAT IT CANNOT SHOW: a verdict. This library deliberately does not emit a score.
 */
import { createEvmAdapter, CHAIN_ENV } from '../src/adapters/evm.mjs';
import { checkContract } from '../src/contract/index.mjs';
import { explain } from '../src/sources/index.mjs';
import { replayAdapter } from '../test/fixtures/replay.mjs';

const argv = process.argv.slice(2);
const offline = argv[0] === '--offline';
const args = offline ? argv.slice(1) : argv;

function usage(msg) {
  console.error(`${msg}\n
Usage:
  node examples/check-contract.mjs <chain> <address>     chains: ${Object.keys(CHAIN_ENV).join(', ')}
  node examples/check-contract.mjs --offline <fixture>   fixtures: bsc-usdt, bsc-safemoon,
                                                         base-usdc, base-usdc-impl, base-eoa`);
  process.exit(1);
}

let adapter, address, chain;
if (offline) {
  const name = args[0];
  if (!name) usage('An --offline run needs a fixture name.');
  try { adapter = replayAdapter(name, { onMiss: 'unknown' }); }
  catch { usage(`No fixture named "${name}".`); }
  ({ address, chain } = adapter.meta);
  console.log(`# REPLAY of a recorded fixture — ${adapter.meta.label}`);
  console.log(`# recorded ${adapter.meta.recordedAt} from ${adapter.meta.source}\n`);
} else {
  [chain, address] = args;
  if (!chain || !address) usage('Both a chain and an address are required.');
  if (!CHAIN_ENV[chain]) usage(`Unknown chain "${chain}".`);
  try { adapter = createEvmAdapter({ chain }); }
  catch (err) { usage(err.message); }
  console.log(`# LIVE query of ${adapter.endpoint}\n`);
}

const result = await checkContract(address, { chain, adapter });

console.log(`${address}  on ${chain}`);
console.log('-'.repeat(72));
console.log(explain(result, { indent: '  ' }));

// The notes are where the honesty lives. Printing them separately keeps the summary readable
// without letting a reader mistake a heuristic for a measurement.
const notes = Object.entries(result).filter(([, f]) => f && f.note);
if (notes.length) {
  console.log(`\n${'-'.repeat(72)}\nCAVEATS — read these before acting on anything above:`);
  for (const [key, f] of notes) console.log(`\n  [${key}]\n    ${f.note.replace(/\s+/g, ' ').match(/.{1,86}(\s|$)/g).join('\n    ').trim()}`);
}

const unknowns = Object.entries(result).filter(([, f]) => f && f.known === false);
console.log(`\n${'-'.repeat(72)}`);
console.log(unknowns.length
  ? `${unknowns.length} field(s) could NOT be established: ${unknowns.map(([k]) => k).join(', ')}.\nThis library reports that as unknown. It does not guess, and it does not score.`
  : 'Every field was established. That is not the same as "this token is safe" — these are\ncapability findings, not a verdict.');

const proxy = result.upgradeable;
if (proxy && proxy.known && proxy.value.detected && proxy.value.implementation) {
  console.log(`\nNOTE: this address is a PROXY. The checks above describe the proxy's own bytecode.`);
  console.log(`Re-run against the implementation for the real logic:`);
  console.log(`  node examples/check-contract.mjs ${chain} ${proxy.value.implementation}`);
}
