#!/usr/bin/env node
/**
 * Re-record test/fixtures/*.json from live mainnet.
 *
 * Run: node tools/record-fixtures.mjs
 * Tests replay these, so CI is offline and deterministic. Re-run when a target contract is
 * upgraded, or when a new check needs a storage slot / call that was not captured before.
 *
 * CANNOT determine: whether a public endpoint told us the truth. Fixtures record what one
 * node said at one moment; each file keeps its source URL and timestamp so a reviewer can
 * re-verify independently.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createEvmAdapter } from '../src/adapters/evm.mjs';
import {
  EIP1967_IMPLEMENTATION_SLOT, EIP1967_ADMIN_SLOT, EIP1967_BEACON_SLOT,
  EIP1822_PROXIABLE_SLOT, ZEPPELINOS_IMPLEMENTATION_SLOT, ZEPPELINOS_ADMIN_SLOT,
} from '../src/contract/index.mjs';
import { selector } from '../src/util/keccak.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

// Public endpoints that answered when these fixtures were recorded. Note that
// bsc-dataseed.binance.org (the .env.example default) was unreachable at record time.
const BSC = process.env.EVM_RPC_BSC || 'https://bsc-rpc.publicnode.com';
const BASE = process.env.EVM_RPC_BASE || 'https://mainnet.base.org';

const SLOTS = [
  EIP1967_IMPLEMENTATION_SLOT, EIP1967_ADMIN_SLOT, EIP1967_BEACON_SLOT,
  EIP1822_PROXIABLE_SLOT, ZEPPELINOS_IMPLEMENTATION_SLOT, ZEPPELINOS_ADMIN_SLOT,
];
const CALLS = ['owner()', 'getOwner()'];

export const TARGETS = [
  { name: 'bsc-usdt', chain: 'bsc', url: BSC, address: '0x55d398326f99059fF775485246999027B3197955',
    label: 'Binance-Peg BSC-USD (USDT) — the known-good control: plain non-proxy token' },
  { name: 'bsc-safemoon', chain: 'bsc', url: BSC, address: '0x8076C74C5e3F5852037F31Ff0093Eeb8c8ADd8D3',
    label: 'SafeMoon v1 — the known-problematic case: reflection/tax token with owner-settable fees' },
  { name: 'base-usdc', chain: 'base', url: BASE, address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    label: 'Circle USDC on Base — pre-EIP-1967 zeppelinos proxy; proxy bytecode exposes no selectors' },
  { name: 'base-usdc-impl', chain: 'base', url: BASE, address: '0x2Ce6311ddAE708829bc0784C967b7d77D19FD779',
    label: 'The implementation behind Base USDC — where the real mint/pause/blacklist logic lives' },
  { name: 'base-eoa', chain: 'base', url: BASE, address: '0x0000000000000000000000000000000000000001',
    label: 'ecrecover precompile address — no deployed bytecode, the not-a-contract case' },
];

async function record(t) {
  const a = createEvmAdapter({ chain: t.chain, url: t.url, retries: 2, timeoutMs: 20_000 });
  const responses = {};
  responses.eth_getCode = await a.getCode(t.address);
  for (const slot of SLOTS) responses['eth_getStorageAt:' + slot.toLowerCase()] = await a.getStorageAt(t.address, slot);
  for (const sig of CALLS) responses['eth_call:' + selector(sig)] = await a.ethCall(t.address, selector(sig));

  const rec = {
    _meta: { label: t.label, chain: t.chain, address: t.address, source: t.url, recordedAt: new Date().toISOString() },
    responses,
  };
  writeFileSync(join(OUT, `${t.name}.json`), JSON.stringify(rec, null, 2) + '\n');
  const bytes = responses.eth_getCode.ok ? (responses.eth_getCode.result.length - 2) / 2 : 'FAILED';
  console.log(`${t.name.padEnd(16)} ${String(bytes).padStart(6)} code bytes  <- ${t.url}`);
}

for (const t of TARGETS) await record(t);
