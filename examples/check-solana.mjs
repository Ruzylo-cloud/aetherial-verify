#!/usr/bin/env node
/**
 * Runnable example: check one Solana mint and print its provenance report.
 *
 *   node examples/check-solana.mjs EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v   # USDC
 *   node examples/check-solana.mjs DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263    # BONK
 *   node examples/check-solana.mjs --rpc https://my.node EPjFWd...
 *
 * Needs SOLANA_RPC (see .env.example) unless --rpc is given. The default public endpoint is
 * heavily rate-limited; a 429 storm here surfaces as UNKNOWN fields with the HTTP status in
 * the reason, which is itself a demonstration of the point.
 *
 * WHAT THIS SHOWS: that a mint authority which is provably absent reads as `false` with the
 * call that established it, while a mint authority we could not read reads as UNKNOWN with a
 * reason — and that the two never render alike.
 * WHAT IT CANNOT SHOW: a verdict. This library deliberately does not emit a score.
 */
import { createSolanaAdapter } from '../src/adapters/solana.mjs';
import { checkSolanaToken } from '../src/solana/index.mjs';
import { explain } from '../src/sources/index.mjs';

const argv = process.argv.slice(2);
let url;
const rpcAt = argv.indexOf('--rpc');
if (rpcAt !== -1) { url = argv[rpcAt + 1]; argv.splice(rpcAt, 2); }
const mint = argv[0];

if (!mint) {
  console.error(`A mint address is required.

Usage:
  node examples/check-solana.mjs [--rpc <url>] <mint>

  USDC  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
  BONK  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`);
  process.exit(1);
}

let adapter;
try { adapter = createSolanaAdapter({ url }); }
catch (err) { console.error(err.message); process.exit(1); }

console.log(`# LIVE query of ${adapter.endpoint}\n`);
const result = await checkSolanaToken(mint, { adapter });

console.log(`${mint}  on solana`);
console.log('-'.repeat(72));
console.log(explain(result, { indent: '  ' }));

// The notes are where the honesty lives. Printing them separately keeps the summary readable
// without letting a reader mistake a capability for a verdict.
const notes = Object.entries(result).filter(([, f]) => f && f.note);
if (notes.length) {
  console.log(`\n${'-'.repeat(72)}\nCAVEATS — read these before acting on anything above:`);
  for (const [key, f] of notes) {
    console.log(`\n  [${key}]\n    ${f.note.replace(/\s+/g, ' ').match(/.{1,86}(\s|$)/g).join('\n    ').trim()}`);
  }
}

const unknowns = Object.entries(result).filter(([, f]) => f && f.known === false);
console.log(`\n${'-'.repeat(72)}`);
console.log(unknowns.length
  ? `${unknowns.length} field(s) could NOT be established: ${unknowns.map(([k]) => k).join(', ')}.\nThis library reports that as unknown. It does not guess, and it does not score.`
  : 'Every field was established. That is not the same as "this token is safe" — these are\ncapability findings, not a verdict.');

const mintAuth = result.mintAuthority;
if (mintAuth && mintAuth.known && mintAuth.value === false) {
  console.log(`\nNOTE: the mint authority is provably absent — this is a READ FACT, not a default.`);
  console.log(`Compare it with any UNKNOWN field above: those were not read at all.`);
}
