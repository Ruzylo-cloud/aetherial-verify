/**
 * Tests for src/contract — run offline against RECORDED mainnet fixtures (test/fixtures/*.json,
 * captured by tools/record-fixtures.mjs; each file carries its source endpoint and timestamp).
 *
 * The suite's real job is not "does the code run" but "does it ever claim to know something it
 * does not". Several tests below exist purely to pin honest FALSE NEGATIVES in place, so that a
 * future refactor cannot quietly upgrade a guess into a claim.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { checkContract, scanSelectors, SIGNATURES, EIP1967_IMPLEMENTATION_SLOT, EIP1822_PROXIABLE_SLOT, ZEPPELINOS_IMPLEMENTATION_SLOT } from '../src/contract/index.mjs';
import { keccak256Utf8, selector } from '../src/util/keccak.mjs';
import { isAddress, rpcUrlFor, createEvmAdapter } from '../src/adapters/evm.mjs';
import { fullyKnown, explain } from '../src/sources/index.mjs';
import { replayAdapter, failingAdapter, loadFixture } from './fixtures/replay.mjs';

const CHECK_FIELDS = ['isContract', 'mintAuthority', 'pausable', 'blacklist', 'upgradeable', 'ownershipRenounced', 'transferTaxDetected'];
const FIXTURES = ['bsc-usdt', 'bsc-safemoon', 'base-usdc', 'base-usdc-impl', 'base-eoa'];

async function run(name) {
  const adapter = replayAdapter(name);
  return { adapter, result: await checkContract(adapter.meta.address, { chain: adapter.meta.chain, adapter }) };
}

// ---------------------------------------------------------------- keccak / slot derivation

test('keccak256 matches published vectors (guards every selector in the library)', () => {
  assert.equal(keccak256Utf8(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256Utf8('abc'), '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(selector('transfer(address,uint256)'), '0xa9059cbb');
  assert.equal(selector('owner()'), '0x8da5cb5b');
});

test('proxy slot constants are derived from the specs, not copied from memory', () => {
  // EIP-1967: keccak256("eip1967.proxy.implementation") - 1
  const hashed = BigInt(keccak256Utf8('eip1967.proxy.implementation'));
  assert.equal('0x' + (hashed - 1n).toString(16).padStart(64, '0'), EIP1967_IMPLEMENTATION_SLOT);
  // EIP-1822 and the legacy zeppelinos slots are used directly, with NO minus one.
  assert.equal(EIP1822_PROXIABLE_SLOT, keccak256Utf8('PROXIABLE'));
  assert.equal(ZEPPELINOS_IMPLEMENTATION_SLOT, keccak256Utf8('org.zeppelinos.proxy.implementation'));
});

// ---------------------------------------------------------------- the provenance contract

test('every field of every fixture is sourced() or unknown() — never a bare value', async () => {
  for (const name of FIXTURES) {
    const { result } = await run(name);
    for (const field of CHECK_FIELDS) {
      const f = result[field];
      assert.ok(f && typeof f === 'object', `${name}.${field} must be an object`);
      assert.equal(typeof f.known, 'boolean', `${name}.${field} must carry .known`);
      if (f.known) assert.ok(f.call, `${name}.${field} known values must name the call that produced them`);
      else assert.ok(f.reason, `${name}.${field} unknown values must carry a reason`);
    }
  }
});

test('a dead RPC yields unknown() for every check — never false, never 0', async () => {
  const adapter = failingAdapter('bsc', 'simulated node outage');
  const result = await checkContract('0x55d398326f99059fF775485246999027B3197955', { chain: 'bsc', adapter });
  for (const field of CHECK_FIELDS) {
    assert.equal(result[field].known, false, `${field} must be unknown when the node is down`);
    assert.equal(result[field].value, null, `${field} must not fabricate a value`);
    assert.match(result[field].reason, /simulated node outage/, `${field} must surface the underlying cause`);
  }
  assert.equal(fullyKnown(...CHECK_FIELDS.map((f) => result[f])), false);
});

test('a malformed address is rejected as unknown, not silently treated as an EOA', async () => {
  const result = await checkContract('not-an-address', { chain: 'bsc', adapter: failingAdapter() });
  for (const field of CHECK_FIELDS) assert.equal(result[field].known, false);
  assert.match(result.isContract.reason, /not a 20-byte hex address/);
});

test('heuristic fields always carry a note calling themselves heuristic', async () => {
  const { result } = await run('bsc-safemoon');
  for (const field of ['mintAuthority', 'pausable', 'blacklist', 'transferTaxDetected']) {
    assert.match(result[field].note, /HEURISTIC/, `${field} must not present itself as certain`);
    assert.match(result[field].note, /NOT proof/i, `${field} must state that absence is not proof`);
  }
  assert.match(result.transferTaxDetected.note, /simulat/i, 'tax note must demand confirm-by-simulation');
});

// ---------------------------------------------------------------- known-good control

test('known-good control: BSC-USD (USDT) is a plain non-proxy token with no transfer tax', async () => {
  const { result } = await run('bsc-usdt');
  assert.equal(result.isContract.value, true);
  assert.equal(result.transferTaxDetected.value.detected, false);
  assert.equal(result.pausable.value.detected, false);
  assert.equal(result.blacklist.value.detected, false);
  assert.equal(result.upgradeable.value.detected, false);
  // It IS mintable (Binance-peg tokens are) and ownership is NOT renounced. Reporting that
  // honestly on a blue-chip token is the point: these are capabilities, not verdicts.
  assert.equal(result.mintAuthority.value.detected, true);
  assert.equal(result.ownershipRenounced.value, false);
});

// ---------------------------------------------------------------- known-problematic

test('known-problematic: SafeMoon trips the transfer-tax heuristic with named signatures', async () => {
  const { result } = await run('bsc-safemoon');
  const tax = result.transferTaxDetected.value;
  assert.equal(tax.detected, true);
  assert.equal(tax.confidence, 'medium');
  for (const sig of ['_taxFee()', 'setTaxFeePercent(uint256)', 'reflectionFromToken(uint256,bool)']) {
    assert.ok(tax.dispatchedSignatures.includes(sig), `expected ${sig} in the evidence list`);
  }
  assert.equal(result.ownershipRenounced.value, false);
});

test('the tax heuristic reports evidence, never a rate', async () => {
  const { result } = await run('bsc-safemoon');
  const keys = Object.keys(result.transferTaxDetected.value);
  for (const forbidden of ['rate', 'percent', 'buyTax', 'sellTax', 'taxBps']) {
    assert.ok(!keys.includes(forbidden), `bytecode scanning cannot know ${forbidden}; it must not be reported`);
  }
});

// ---------------------------------------------------------------- proxies

test('Base USDC is detected as a pre-EIP-1967 zeppelinos proxy, with its implementation', async () => {
  const { result } = await run('base-usdc');
  const up = result.upgradeable.value;
  assert.equal(up.detected, true);
  assert.ok(up.standards.includes('zeppelinos.implementation'));
  assert.equal(up.implementation, '0x2ce6311ddae708829bc0784c967b7d77d19fd779');
  assert.equal(up.admin, '0x4fc7850364958d97b4d3f5a08f79db2493f8ca44');
});

test('a proxy REFUSES to report absence: negative scans demote to unknown, positives survive', async () => {
  const proxy = (await run('base-usdc')).result;
  const impl = (await run('base-usdc-impl')).result;

  // The proxy's bytecode is a delegatecall stub, so the scan establishes NOTHING about the
  // token's capabilities. It must say so rather than reporting `detected: false` — Base USDC
  // is the exact case that makes this matter: the proxy scans clean, the implementation
  // carries mint, pause AND blacklist. A clean-looking `false` here would be the library
  // telling a buyer a regulated stablecoin cannot freeze them.
  for (const field of ['mintAuthority', 'pausable', 'blacklist', 'transferTaxDetected']) {
    assert.equal(proxy[field].known, false,
      `${field} must be unknown on a proxy — a dispatcher's bytecode is not the token's logic`);
    assert.match(proxy[field].reason, /proxy/i);
  }

  // Unknown must still carry the way OUT: the implementation address to re-run against.
  assert.match(proxy.mintAuthority.reason, /0x2ce6311ddae708829bc0784c967b7d77d19fd779/i);
  assert.match(proxy.upgradeable.note, /re-run checkContract/i);

  // Scanning the IMPLEMENTATION finds all three. USDC really is pausable, mintable and
  // blacklisting — legitimately so, being a regulated stablecoin.
  assert.equal(impl.blacklist.value.detected, true);
  assert.equal(impl.pausable.value.detected, true);
  assert.equal(impl.mintAuthority.value.detected, true);
  assert.ok(impl.blacklist.value.dispatchedSignatures.includes('isBlacklisted(address)'));
});

test('proxy demotion never swallows a POSITIVE match on the proxy itself', async () => {
  // Absence is uninformative on a proxy; PRESENCE is not. A mint selector dispatched by the
  // proxy's OWN bytecode is a fact about code really deployed at this address, and demoting it
  // to `unknown` would lose a real finding. Without this guard the demotion is free to
  // over-reach and silence every capability finding on every proxy in existence.
  //
  // Built by grafting the implementation's bytecode onto the proxy's storage slots: a contract
  // that is unmistakably a proxy AND unmistakably dispatches mint/pause/blacklist itself.
  const proxyFx = loadFixture('base-usdc');
  const implFx = loadFixture('base-usdc-impl');
  const grafted = replayAdapter('base-usdc');
  grafted.getCode = async () => implFx.responses['eth_getCode'];

  const r = await checkContract(proxyFx._meta.address, { chain: proxyFx._meta.chain, adapter: grafted });

  assert.equal(r.upgradeable.value.detected, true, 'graft must still be a detected proxy');
  for (const field of ['mintAuthority', 'pausable', 'blacklist']) {
    assert.equal(r[field].known, true,
      `${field} matched in the proxy's own bytecode — demotion must not erase a positive`);
    assert.equal(r[field].value.detected, true);
  }
});

// ---------------------------------------------------------------- not a contract

test('an address with no bytecode reports isContract:false and unknown (not false) elsewhere', async () => {
  const { result } = await run('base-eoa');
  assert.equal(result.isContract.known, true);
  assert.equal(result.isContract.value, false);
  for (const field of ['mintAuthority', 'pausable', 'blacklist', 'transferTaxDetected']) {
    assert.equal(result[field].known, false, `${field} must be unknown, not false — there is nothing to scan`);
    assert.match(result[field].reason, /no deployed bytecode/);
  }
  // owner() returned "0x" (empty), which is NOT a zero address. Renouncement is unknown.
  assert.equal(result.ownershipRenounced.known, false);
  assert.match(result.ownershipRenounced.reason, /empty data/);
});

// ---------------------------------------------------------------- unit-level

test('scanSelectors distinguishes a PUSH4 dispatch from a coincidental byte run', () => {
  const sel = selector('pause()').slice(2);
  const candidates = [{ sig: 'pause()', sel }];

  const dispatched = scanSelectors('0x6080604063' + sel + '8014', candidates);
  assert.deepEqual(dispatched.dispatched, ['pause()']);
  assert.deepEqual(dispatched.weakOnly, []);

  const weak = scanSelectors('0x' + 'ff' + sel + 'ff', candidates);
  assert.deepEqual(weak.dispatched, [], 'a non-PUSH4 occurrence must not count as dispatched');
  assert.deepEqual(weak.weakOnly, ['pause()'], 'but it must still be reported as a weak match');

  const none = scanSelectors('0x60806040', candidates);
  assert.deepEqual(none.present, []);
});

test('signature sets are non-empty and canonical (no spaces, parenthesised)', () => {
  for (const [group, sigs] of Object.entries(SIGNATURES)) {
    assert.ok(sigs.length > 0, `${group} must list signatures`);
    for (const sig of sigs) assert.match(sig, /^[A-Za-z_][A-Za-z0-9_]*\([a-z0-9,\[\]]*\)$/, `${group}: "${sig}" is not canonical`);
  }
});

test('isAddress accepts 20-byte hex and rejects everything else', () => {
  assert.equal(isAddress('0x55d398326f99059fF775485246999027B3197955'), true);
  for (const bad of ['0x55d3', '55d398326f99059fF775485246999027B3197955', '0xZZ', '', null, 42]) {
    assert.equal(isAddress(bad), false, `${bad} must be rejected`);
  }
});

test('adapter configuration errors throw (they are bugs), unlike RPC failures (which are facts)', () => {
  assert.throws(() => rpcUrlFor('ethereum', {}), /Unsupported chain/);
  assert.throws(() => rpcUrlFor('bsc', {}), /EVM_RPC_BSC is not set/);
  assert.equal(rpcUrlFor('base', { EVM_RPC_BASE: 'https://example.invalid' }), 'https://example.invalid');
  assert.equal(createEvmAdapter({ chain: 'bsc', url: 'https://example.invalid' }).chain, 'bsc');
});

test('a transport failure returns {ok:false} rather than throwing', async () => {
  const adapter = createEvmAdapter({
    chain: 'bsc', url: 'https://example.invalid', retries: 0,
    fetchImpl: async () => { throw new Error('ENOTFOUND'); },
  });
  const res = await adapter.getCode('0x55d398326f99059fF775485246999027B3197955');
  assert.equal(res.ok, false);
  assert.match(res.error, /ENOTFOUND/);
});

test('an RPC-level error is reported verbatim and not retried away', async () => {
  let calls = 0;
  const adapter = createEvmAdapter({
    chain: 'base', url: 'https://example.invalid', retries: 3,
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ error: { code: -32000, message: 'method not supported' } }) }; },
  });
  const res = await adapter.ethCall('0x0000000000000000000000000000000000000001', '0x8da5cb5b');
  assert.equal(res.ok, false);
  assert.match(res.error, /method not supported/);
  assert.equal(calls, 1, 'a definite answer from the node must not be retried');
});

// ---------------------------------------------------------------- fixtures + rendering

test('fixtures are real recordings that name their source and time', () => {
  for (const name of FIXTURES) {
    const fx = loadFixture(name);
    assert.match(fx._meta.source, /^https:\/\//, `${name} must record the endpoint it came from`);
    assert.match(fx._meta.recordedAt, /^\d{4}-\d{2}-\d{2}T/, `${name} must record when`);
    assert.ok(isAddress(fx._meta.address), `${name} must record which address`);
    assert.ok(fx.responses.eth_getCode.ok, `${name} must contain a successful eth_getCode`);
  }
});

test('explain() renders unknowns visibly rather than hiding them', async () => {
  const { result } = await run('base-eoa');
  const text = explain(result);
  assert.match(text, /mintAuthority: UNKNOWN/);
  assert.match(text, /isContract: false/);
  assert.ok(text.includes('via eth_getCode'), 'known values must show their provenance');
});
