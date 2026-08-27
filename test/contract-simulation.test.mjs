/**
 * Tests for the SIMULATION half of src/contract — transfer tax, honeypot, ownership and the
 * live freeze confirmations — plus the invariant that binds the whole library.
 *
 * These run against hand-built fixtures (test/fixtures/sim-*.json) rather than recordings,
 * because the scenarios that matter here cannot be found on demand on mainnet: a token that
 * takes exactly 10% wallet-to-wallet, a sell that reverts while the buy succeeds, and a node
 * that does not implement eth_simulateV1 at all. Each fixture states that it is synthetic.
 *
 * As with contract.test.mjs, most of these tests exist to pin HONEST NON-ANSWERS in place. A
 * refactor that made `nodeCannotSimulate` report "0% tax" would pass every functional test in
 * this repo and would be the single worst regression the library could ship.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { checkTransferTax, transferTaxHeuristic } from '../src/contract/tax.mjs';
import { simulateHoneypot } from '../src/contract/honeypot.mjs';
import { checkOwnership } from '../src/contract/ownership.mjs';
import { checkFreeze } from '../src/contract/freeze.mjs';
import { checkProxy } from '../src/contract/proxy.mjs';
import { checkMintAuthority } from '../src/contract/mint.mjs';
import { checkContract, CONTRACT_FIELDS, SIMULATION_FIELDS } from '../src/contract/index.mjs';
import { selector } from '../src/util/keccak.mjs';

const TOKEN = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');

function loadScenario(file, name) {
  const fx = JSON.parse(readFileSync(new URL(`./fixtures/${file}.json`, import.meta.url), 'utf8'));
  const responses = fx.scenarios[name];
  assert.ok(responses, `fixture ${file} has no scenario "${name}"`);
  return { meta: fx._meta, responses };
}

/**
 * Adapter over a scenario map. An unrecorded call becomes a REVERT rather than a thrown
 * error, because that is what a node does when a contract has no such function — and every
 * module here must degrade to unknown() on it rather than inventing a value.
 */
function scenarioAdapter(file, name, extra = {}) {
  const { meta, responses } = loadScenario(file, name);
  const all = { ...responses, ...extra };
  const get = (key, fallbackKey) =>
    all[key] ?? (fallbackKey ? all[fallbackKey] : undefined) ??
    { ok: false, error: `${key}: RPC error 3 execution reverted` };
  const call = async (method, params = []) => {
    if (method === 'eth_call') return get('eth_call:' + String(params[0]?.data).toLowerCase(), 'eth_call');
    return get(method);
  };
  return {
    chain: meta.chain, endpoint: `scenario:${file}/${name}`, meta, call,
    getCode: async () => get('eth_getCode'),
    getStorageAt: async (_a, slot) => get('eth_getStorageAt:' + String(slot).toLowerCase()),
    ethCall: async (_to, data) => call('eth_call', [{ data }]),
    getLogs: async () => get('eth_getLogs'),
  };
}

// ------------------------------------------------------------------ transfer tax (measured)

test('a measured 10% fee is reported as 1000 bps, with the amounts it was derived from', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'taxed10pct');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(transferTax.known, true);
  assert.equal(transferTax.value.detected, true);
  assert.equal(transferTax.value.taxBps, 1000);
  assert.equal(transferTax.value.taxPercent, 10);
  assert.equal(transferTax.value.sent, '1000');
  assert.equal(transferTax.value.received, '900');
  assert.match(transferTax.note, /MEASURED/);
  assert.match(transferTax.call, /eth_simulateV1/);
});

test('a measured ZERO fee is still a measurement, and still refuses to generalise', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'untaxed');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(transferTax.known, true);
  assert.equal(transferTax.value.taxBps, 0);
  assert.equal(transferTax.value.detected, false);
  // The distinction the whole library exists for: this 0 is a measurement, and it says so.
  assert.match(transferTax.note, /0 bps here means this transfer was untaxed, never that the token is untaxed/);
});

test('a node without eth_simulateV1 yields unknown — NEVER a 0% tax', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'nodeCannotSimulate');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(transferTax.known, false);
  assert.equal(transferTax.value, null);
  assert.match(transferTax.reason, /eth_simulateV1/);
  assert.match(transferTax.reason, /NOT A ZERO-TAX RESULT/);
});

test('a reverting transfer measures no tax, and does not pretend otherwise', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'transferReverts');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(transferTax.known, false);
  assert.match(transferTax.reason, /reverted/);
  assert.match(transferTax.reason, /TRANSFER_BLOCKED/);
});

test('an implausible delta (rebase/reflection) produces no percentage at all', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'rebasing');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(transferTax.known, false);
  assert.match(transferTax.reason, /implausible delta/);
});

test('no holder to simulate from is unknown, not an untaxed token', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'noHolders');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(transferTax.known, false);
  assert.match(transferTax.reason, /no sender to simulate from/);
  assert.match(transferTax.reason, /not evidence of a zero tax/);
});

test('the tax heuristic and the tax measurement are different fields making different claims', async () => {
  const adapter = scenarioAdapter('sim-transfer-tax', 'taxed10pct');
  const { transferTax } = await checkTransferTax(TOKEN, { adapter, chain: 'bsc' });
  const heuristic = transferTaxHeuristic('0x6080604063' + selector('_taxFee()').slice(2) + '80', 'eth_getCode(...)');
  // A measurement knows the rate and not the mechanism; a scan knows the mechanism and never
  // the rate. Neither may borrow the other's vocabulary.
  assert.ok('taxBps' in transferTax.value && !('dispatchedSignatures' in transferTax.value));
  assert.ok('dispatchedSignatures' in heuristic.value && !('taxBps' in heuristic.value));
  assert.match(heuristic.note, /HEURISTIC/);
});

// ------------------------------------------------------------------ honeypot

test('buy succeeds + sell reverts is reported as the honeypot signature', async () => {
  const adapter = scenarioAdapter('sim-honeypot', 'trapped');
  const { honeypot } = await simulateHoneypot(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(honeypot.known, true);
  assert.equal(honeypot.value.detected, true);
  assert.equal(honeypot.value.verdict, 'sell-reverted');
  assert.equal(honeypot.value.buy, 'succeeded');
  assert.match(honeypot.value.sell, /TRANSFER_FROM_FAILED/);
  assert.match(honeypot.note, /Confirm against a second node/);
});

test('buy and sell both succeeding is "no block observed" — explicitly NOT a safety claim', async () => {
  const adapter = scenarioAdapter('sim-honeypot', 'tradesBothWays');
  const { honeypot } = await simulateHoneypot(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(honeypot.known, true);
  assert.equal(honeypot.value.detected, false);
  assert.equal(honeypot.value.verdict, 'no-block-observed');
  assert.match(honeypot.note, /NOT a safety claim/);
  assert.ok(!/\bsafe\b/i.test(JSON.stringify(honeypot.value)), 'the value must never carry the word "safe"');
});

test('a buy that reverts makes the sell leg meaningless, so the result is unknown', async () => {
  const adapter = scenarioAdapter('sim-honeypot', 'buyReverts');
  const { honeypot } = await simulateHoneypot(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(honeypot.known, false);
  assert.match(honeypot.reason, /neither "honeypot" nor "safe"/);
});

test('without eth_simulateV1 the honeypot check can only report unknown, never a verdict', async () => {
  const adapter = scenarioAdapter('sim-honeypot', 'nodeCannotSimulate');
  const { honeypot } = await simulateHoneypot(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(honeypot.known, false);
  assert.equal(honeypot.value, null);
  assert.match(honeypot.reason, /does not support eth_simulateV1/);
  assert.match(honeypot.reason, /A buy that works is not evidence of anything on its own/);
});

test('no pair on the registered factories is unknown, not a clean result', async () => {
  const adapter = scenarioAdapter('sim-honeypot', 'noPair');
  const { honeypot } = await simulateHoneypot(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(honeypot.known, false);
  assert.match(honeypot.reason, /no pair on the factories checked/);
  assert.match(honeypot.reason, /not a clean result/);
});

// ------------------------------------------------------------------ ownership, three ways

/** Minimal adapter that answers only the calls listed, reverting on everything else. */
function ownerAdapter({ owner, getOwner, ownerCode = '0x' }) {
  const answers = {
    [selector('owner()')]: owner,
    [selector('getOwner()')]: getOwner,
  };
  return {
    chain: 'bsc',
    ethCall: async (_to, data) => {
      const a = answers[data];
      return a === undefined ? { ok: false, error: 'eth_call: RPC error 3 execution reverted' } : { ok: true, result: a };
    },
    getCode: async () => ({ ok: true, result: ownerCode }),
    getStorageAt: async () => ({ ok: true, result: '0x' + '0'.repeat(64) }),
    getLogs: async () => ({ ok: true, result: [] }),
    call: async () => ({ ok: false, error: 'not scripted' }),
  };
}

test('no owner() function is UNKNOWN — the fact a scanner most often fakes', async () => {
  const r = await checkOwnership(TOKEN, { adapter: ownerAdapter({}) });
  assert.equal(r.ownershipRenounced.known, false);
  assert.equal(r.owner.known, false);
  assert.equal(r.ownerIsContract.known, false);
  assert.match(r.ownershipRenounced.reason, /NOT evidence that ownership was renounced/);
});

test('owner() returning empty data is not a zero address', async () => {
  const r = await checkOwnership(TOKEN, { adapter: ownerAdapter({ owner: '0x' }) });
  assert.equal(r.ownershipRenounced.known, false);
  assert.match(r.owner.reason, /empty data/);
});

test('owner() = zero address is renounced, and the owner account is then unclassifiable', async () => {
  const r = await checkOwnership(TOKEN, { adapter: ownerAdapter({ owner: '0x' + pad(ZERO) }) });
  assert.equal(r.owner.value, ZERO);
  assert.equal(r.ownershipRenounced.value, true);
  assert.equal(r.ownerIsContract.known, false, 'there is no account to classify');
  assert.match(r.ownershipRenounced.note, /Burn-address owners/);
});

test('an EOA owner and a contract owner are distinguished, and neither is called safe', async () => {
  const eoa = await checkOwnership(TOKEN, { adapter: ownerAdapter({ owner: '0x' + pad('0xabababababababababababababababababababab') }) });
  assert.equal(eoa.ownershipRenounced.value, false);
  assert.equal(eoa.ownerIsContract.value, false);
  assert.match(eoa.ownerIsContract.note, /one private key/);

  const multisig = await checkOwnership(TOKEN, {
    adapter: ownerAdapter({ owner: '0x' + pad('0xabababababababababababababababababababab'), ownerCode: '0x6080604052' }),
  });
  assert.equal(multisig.ownerIsContract.value, true);
  assert.match(multisig.ownerIsContract.note, /CANNOT tell those apart/);
});

test('getOwner() is used when owner() is absent (the BEP-20 spelling)', async () => {
  const r = await checkOwnership(TOKEN, { adapter: ownerAdapter({ getOwner: '0x' + pad(ZERO) }) });
  assert.equal(r.ownershipRenounced.value, true);
  assert.match(r.owner.call, /getOwner\(\)/);
});

// ------------------------------------------------------------------ live freeze confirmation

test('pausedNow says it was not attempted rather than implying a clean read', async () => {
  const code = '0x6080604063' + selector('paused()').slice(2) + '80';
  const { pausedNow, pausable } = await checkFreeze(TOKEN, { code, codeCall: 'eth_getCode(...)', adapter: ownerAdapter({}) });
  assert.equal(pausable.value.detected, true);
  assert.equal(pausedNow.known, false);
  assert.match(pausedNow.reason, /not attempted/);
});

test('paused() answering false is a sourced fact about NOW, distinct from the capability', async () => {
  const code = '0x6080604063' + selector('paused()').slice(2) + '80';
  const adapter = ownerAdapter({});
  adapter.ethCall = async (_to, data) =>
    data === selector('paused()') ? { ok: true, result: '0x' + '0'.repeat(64) } : { ok: false, error: 'reverted' };
  const { pausedNow } = await checkFreeze(TOKEN, { code, codeCall: 'eth_getCode(...)', adapter, confirm: true });
  assert.equal(pausedNow.known, true);
  assert.equal(pausedNow.value, false);
  assert.match(pausedNow.note, /can be paused one block later/);
});

test('a blacklist confirmed by a live call outranks the scan and says so', async () => {
  const code = '0x6080604063' + selector('isBlacklisted(address)').slice(2) + '80';
  const adapter = ownerAdapter({});
  adapter.ethCall = async (_to, data) =>
    data.startsWith(selector('isBlacklisted(address)'))
      ? { ok: true, result: '0x' + '0'.repeat(64) }
      : { ok: false, error: 'reverted' };
  const { blacklist } = await checkFreeze(TOKEN, { code, codeCall: 'eth_getCode(...)', adapter, confirm: true });
  assert.equal(blacklist.value.confidence, 'high');
  assert.match(blacklist.note, /CONFIRMED by call/);
});

// ------------------------------------------------------------------ programmer errors

test('malformed input THROWS in the per-check modules (it is a bug, not a chain fact)', async () => {
  const adapter = ownerAdapter({});
  await assert.rejects(() => checkOwnership('nope', { adapter }), /not a 20-byte hex address/);
  await assert.rejects(() => checkProxy('nope', { adapter }), /not a 20-byte hex address/);
  await assert.rejects(() => checkMintAuthority('nope', { adapter }), /not a 20-byte hex address/);
  await assert.rejects(() => checkTransferTax('nope', { adapter }), /not a 20-byte hex address/);
  await assert.rejects(() => simulateHoneypot('nope', { adapter }), /not a 20-byte hex address/);
  await assert.rejects(() => checkProxy(TOKEN, {}), /requires an adapter/);
  await assert.rejects(() => checkContract(TOKEN, {}), /requires an adapter/);
});

// ------------------------------------------------------------------ the invariant

test('THE INVARIANT: no check ever returns a bare 0, false or [] for an unestablished field', async () => {
  // A node that fails every request. Every field of the full report — simulations included —
  // must come back unknown with a null value. If any of them ever answers `false`, `0` or an
  // empty array here, the library is lying, and this assertion is where that gets caught.
  const dead = {
    chain: 'bsc', endpoint: 'dead',
    call: async () => ({ ok: false, error: 'node unreachable' }),
    getCode: async () => ({ ok: false, error: 'node unreachable' }),
    getStorageAt: async () => ({ ok: false, error: 'node unreachable' }),
    ethCall: async () => ({ ok: false, error: 'node unreachable' }),
    getLogs: async () => ({ ok: false, error: 'node unreachable' }),
  };
  const report = await checkContract(TOKEN, { adapter: dead, chain: 'bsc', simulate: true });

  for (const field of [...CONTRACT_FIELDS, ...SIMULATION_FIELDS]) {
    const f = report[field];
    assert.ok(f, `${field} must be present in the report`);
    if (field === 'address' || field === 'chain') continue; // caller-supplied, always known
    assert.equal(f.known, false, `${field} must be unknown when nothing could be read`);
    assert.equal(f.value, null, `${field} must not fabricate a value`);
    assert.notEqual(f.value, false, `${field} must never be a bare false`);
    assert.notEqual(f.value, 0, `${field} must never be a bare 0`);
    assert.ok(!Array.isArray(f.value), `${field} must never be a bare empty array`);
    assert.ok(f.reason && f.reason.length > 20, `${field} must explain itself`);
  }
});

test('the report names its scan target, so a proxy result is never mistaken for the token', async () => {
  const adapter = scenarioAdapter('sim-honeypot', 'noPair', { eth_getCode: { ok: true, result: '0x6080604052' } });
  // Every proxy slot reads as empty: this address is plain code, not a dispatcher.
  adapter.getStorageAt = async () => ({ ok: true, result: '0x' + '0'.repeat(64) });
  const report = await checkContract(TOKEN, { adapter, chain: 'bsc' });
  assert.equal(report.scanTarget.known, true);
  assert.equal(report.scanTarget.value.scanned, TOKEN);
  assert.equal(report.scanTarget.value.logicLivesAt, TOKEN, 'no proxy slot set, so logic is here');
});
