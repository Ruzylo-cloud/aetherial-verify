/**
 * Tests for src/solana and src/adapters/solana.mjs — offline, through the real adapter, over
 * an injected fetchImpl (test/fixtures/solana-replay.mjs).
 *
 * The suite's job is not "does the code run". It is: can this adapter ever claim to know
 * something it does not? Solana makes that question sharper than the EVM side does, because
 * here `mintAuthority: false` is a real claim — the account was read and the authority is
 * null — rather than a heuristic's silence. So most of what follows exists to pin the
 * distinction between a READ negative and an UNREAD field, and to stop a future refactor
 * quietly turning the second into the first.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSolanaAdapter, solanaRpcUrl, TOKEN_PROGRAM_ID } from '../src/adapters/solana.mjs';
import { base58Decode, base58Encode, isSolanaAddress } from '../src/util/base58.mjs';
import { isOnCurve, findProgramAddress, metadataPda, METADATA_PROGRAM_ID } from '../src/util/pda.mjs';
import { decodeMintAccount } from '../src/solana/account.mjs';
import {
  checkSolanaToken, checkSolanaMintAuthority, checkSolanaFreezeAuthority,
  checkSolanaSupply, checkSolanaMetadata, checkSolanaTopHolders, SOLANA_FIELDS,
} from '../src/solana/index.mjs';
import { fullyKnown, explain } from '../src/sources/index.mjs';
import { fixtureFetch, deadFetch, httpErrorFetch, rateLimitedFetch, loadSolanaFixture } from './fixtures/solana-replay.mjs';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

/** An adapter over a fixture. backoffMs 0 keeps the retry tests instant. */
const on = (fixture) => createSolanaAdapter({ url: 'fixture://solana', fetchImpl: fixtureFetch(fixture), backoffMs: 0 });
const dead = (fetchImpl) => createSolanaAdapter({ url: 'fixture://dead', fetchImpl, backoffMs: 0, retries: 1 });

// ------------------------------------------------------------------ base58, against vectors

test('base58 round-trips and matches published vectors', () => {
  // Bitcoin base58 test vectors — the encoding is not ours to invent.
  assert.equal(base58Encode(new TextEncoder().encode('Hello World!')), '2NEpo7TZRRrLZSi2U');
  assert.equal(new TextDecoder().decode(base58Decode('2NEpo7TZRRrLZSi2U')), 'Hello World!');
  assert.equal(base58Encode(Uint8Array.from([0, 0, 0, 1])), '1112');
  assert.equal(base58Encode(new Uint8Array(0)), '');
  assert.deepEqual([...base58Decode('')], []);
});

test('leading zero bytes survive the round trip — dropping them yields a 31-byte "address"', () => {
  // The system program id is 32 zero bytes; a naive implementation renders it as '' and a
  // naive decoder turns '111…1' into an empty buffer. Either bug produces an address that
  // still looks plausible, which is why this is pinned.
  const SYSTEM = '11111111111111111111111111111111';
  assert.equal(base58Decode(SYSTEM).length, 32);
  assert.ok(base58Decode(SYSTEM).every((b) => b === 0));
  assert.equal(base58Encode(new Uint8Array(32)), SYSTEM);
  assert.equal(base58Decode(USDC).length, 32);
  assert.equal(base58Encode(base58Decode(USDC)), USDC);
});

test('a malformed base58 address throws — it is a caller bug, not a chain fact', () => {
  assert.throws(() => base58Decode('not-base58-0OIl'), /not a base58 character/);
  assert.throws(() => base58Decode(42), /expected a string/);
  assert.equal(isSolanaAddress('0x55d398326f99059fF775485246999027B3197955'), false);
  assert.equal(isSolanaAddress(USDC), true);
});

// ------------------------------------------------------------------ ed25519 / PDA derivation

test('the curve test separates wallets from program-derived addresses', () => {
  assert.equal(isOnCurve(USDC), true, 'a mint address is an ordinary ed25519 point');
  // Every PDA is chosen precisely because it is OFF the curve.
  const pda = findProgramAddress(['metadata'], METADATA_PROGRAM_ID);
  assert.equal(isOnCurve(pda.address), false);
  assert.ok(pda.bump >= 0 && pda.bump <= 255);
  assert.equal(isOnCurve(new Uint8Array(31)), false, 'a wrong-length key is not a point');
});

test('the Metaplex metadata PDA matches the published address for USDC', () => {
  // If this derivation drifts, the metadata check silently reads the wrong account and reports
  // some other token's mutability as this one's. Pinned against the known mainnet value.
  assert.equal(metadataPda(USDC).address, '5x38Kp4hvdomTCnCrAny4UtMUt5rQBdB6px2K1Ui45Wq');
  assert.equal(metadataPda(BONK).address, 'FDZZbyY9XGpL3CNKUZxLk3wFTTQYL3TkDiDzqxrizcPN');
  assert.throws(() => findProgramAddress([new Uint8Array(33)], METADATA_PROGRAM_ID), /at most 32 bytes/);
});

// ------------------------------------------------------------------ the COption decode

test('a null COption authority decodes as null, never as the all-zeros pubkey', () => {
  // The bug this pins: reading the 32 bytes after a zero discriminator yields the system
  // program id, which would render as "the mint authority is 1111…" — a confident lie.
  const bytes = new Uint8Array(82);
  bytes[36] = 0xe8; bytes[37] = 0x03;      // supply = 1000, little-endian u64
  bytes[44] = 9;                            // decimals
  bytes[45] = 1;                            // isInitialized
  const decoded = decodeMintAccount(bytes);
  assert.equal(decoded.mintAuthority, null);
  assert.equal(decoded.freezeAuthority, null);
  assert.equal(decoded.supply, 1000n);
  assert.equal(typeof decoded.supply, 'bigint', 'supply must never leave this decoder as a Number');
  assert.equal(decoded.decimals, 9);

  const withAuth = new Uint8Array(82);
  withAuth[0] = 1;                          // COption tag = Some
  withAuth.set(base58Decode(USDC), 4);
  withAuth[45] = 1;
  assert.equal(decodeMintAccount(withAuth).mintAuthority, USDC);

  assert.throws(() => decodeMintAccount(new Uint8Array(40)), /at least 82 bytes/);
});

test('u64 supply is carried as BigInt end to end — BONK exceeds exact float range', async () => {
  const { supply } = await checkSolanaSupply(BONK, { adapter: on('solana-bonk') });
  assert.equal(supply.known, true);
  assert.equal(typeof supply.value, 'string', 'supply must be a decimal string, never a Number');
  const asBig = BigInt(supply.value);
  assert.ok(asBig > BigInt(Number.MAX_SAFE_INTEGER), 'this fixture must exercise the >2^53 case');
  assert.notEqual(Number(asBig).toString(), supply.value, 'a float would have lost digits here — that is the point');
});

// ------------------------------------------------------------------ THE central distinction

test('a REVOKED authority is sourced false; an UNREAD authority is unknown — never the same', async () => {
  // This is the library's whole thesis, in one test. BONK's authorities are genuinely null:
  // that is a fact worth stating. A dead node establishes nothing. The two must not render,
  // compare, or serialise alike.
  const read = await checkSolanaMintAuthority(BONK, { adapter: on('solana-bonk') });
  assert.equal(read.mintAuthority.known, true);
  assert.equal(read.mintAuthority.value, false, 'a null COption is a READ negative');
  assert.ok(read.mintAuthority.call.includes('getAccountInfo'), 'a read fact must name the call');
  assert.match(read.mintAuthority.note, /explicitly null/);

  const unread = await checkSolanaMintAuthority(BONK, { adapter: dead(deadFetch()) });
  assert.equal(unread.mintAuthority.known, false);
  assert.equal(unread.mintAuthority.value, null, 'an unknown must never carry a readable value');
  assert.match(unread.mintAuthority.reason, /simulated node outage/);
  assert.match(unread.mintAuthority.reason, /not the same as the authority being absent/i);

  assert.notEqual(read.mintAuthority.known, unread.mintAuthority.known);
  assert.equal(fullyKnown(read.mintAuthority, unread.mintAuthority), false);

  // And a human must not be able to confuse them on a screen either.
  assert.doesNotMatch(explain({ mintAuthority: unread.mintAuthority }), /\bfalse\b/);
  assert.match(explain({ mintAuthority: unread.mintAuthority }), /UNKNOWN/);
});

test('freeze authority: revoked reads false with a reason, unread reads unknown', async () => {
  const revoked = await checkSolanaFreezeAuthority(BONK, { adapter: on('solana-bonk') });
  assert.equal(revoked.freezeAuthority.known, true);
  assert.equal(revoked.freezeAuthority.value, false);
  assert.match(revoked.freezeAuthority.note, /cannot be frozen|No account holding this token can be frozen/);

  const present = await checkSolanaFreezeAuthority(USDC, { adapter: on('solana-usdc') });
  assert.equal(present.freezeAuthority.known, true);
  assert.equal(present.freezeAuthority.value, true);
  assert.match(present.freezeAuthority.note, /can freeze ANY holder/);
  assert.match(present.freezeAuthority.note, /capability finding, not evidence of a scam/);

  const unread = await checkSolanaFreezeAuthority(USDC, { adapter: dead(deadFetch()) });
  assert.equal(unread.freezeAuthority.known, false);
  assert.doesNotMatch(unread.freezeAuthority.reason, /^freezeAuthority: false/);
  assert.match(unread.freezeAuthority.reason, /Do not read this as "cannot be frozen"/);
});

// ------------------------------------------------------------------ full report, recorded data

test('USDC (recorded mainnet): both authorities present, metadata mutable, all sourced', async () => {
  const adapter = on('solana-usdc');
  const r = await checkSolanaToken(USDC, { adapter });
  assert.equal(r.isMint.value, true);
  assert.equal(r.tokenProgram.value, TOKEN_PROGRAM_ID);
  assert.equal(r.mintAuthority.value, true);
  assert.equal(r.freezeAuthority.value, true);
  assert.equal(r.decimals.value, 6);
  assert.ok(BigInt(r.supply.value) > 0n);
  assert.equal(r.tokenSymbol.value, 'USDC');
  assert.equal(r.metadataMutable.value, true);
  assert.ok(isSolanaAddress(r.updateAuthority.value));
  // The fixture is recorded, so this is a claim about real mainnet state at _meta.recordedAt.
  assert.equal(loadSolanaFixture('solana-usdc')._meta.kind, 'recorded');
});

test('BONK (recorded mainnet): both authorities revoked — the sourced-negative case, end to end', async () => {
  const r = await checkSolanaToken(BONK, { adapter: on('solana-bonk') });
  assert.equal(r.mintAuthority.known, true);
  assert.equal(r.mintAuthority.value, false);
  assert.equal(r.freezeAuthority.known, true);
  assert.equal(r.freezeAuthority.value, false);
  assert.match(r.mintAuthority.note, /No further tokens can ever be minted/);
  // Fixed supply is not a safety verdict, and the note must keep saying so.
  assert.match(r.mintAuthority.note, /fixed supply held by three wallets is still concentrated/);
});

test('every field of every fixture is sourced() or unknown() — never a bare value', async () => {
  for (const name of ['solana-usdc', 'solana-bonk', 'solana-holders-pool', 'solana-holders-unresolved']) {
    const fx = loadSolanaFixture(name);
    const r = await checkSolanaToken(fx._meta.mint, { adapter: on(name) });
    for (const field of SOLANA_FIELDS) {
      const f = r[field];
      assert.ok(f && typeof f === 'object', `${name}.${field} must be an object`);
      assert.equal(typeof f.known, 'boolean', `${name}.${field} must carry .known`);
      if (f.known) assert.ok(f.call, `${name}.${field} known values must name the call that produced them`);
      else {
        assert.ok(f.reason, `${name}.${field} unknown values must carry a reason`);
        assert.equal(f.value, null, `${name}.${field} unknown must not carry a value`);
      }
    }
  }
});

// ------------------------------------------------------------------ the dead node

test('a dead node yields unknown() for EVERY field — never false, never 0, never []', async () => {
  const adapter = dead(deadFetch('simulated node outage'));
  const r = await checkSolanaToken(USDC, { adapter });
  const alwaysKnown = new Set(['mint', 'chain']); // caller-supplied, not chain facts
  for (const field of SOLANA_FIELDS) {
    if (alwaysKnown.has(field)) continue;
    assert.equal(r[field].known, false, `${field} must be unknown when the node is down`);
    assert.equal(r[field].value, null, `${field} must not fabricate a value`);
    assert.notEqual(r[field].value, false, `${field} must not degrade to false`);
    assert.notEqual(r[field].value, 0, `${field} must not degrade to zero`);
    assert.match(r[field].reason, /simulated node outage|no ranking was read|NOT established/, `${field} must surface the cause`);
  }
  assert.equal(fullyKnown(...SOLANA_FIELDS.map((f) => r[f])), false);
  const printed = explain(r);
  assert.match(printed, /UNKNOWN/);
  assert.doesNotMatch(printed, /mintAuthority: false/);
});

test('no check returns a bare 0, false or [] for a field it did not establish', async () => {
  // Swept across every failure mode we can produce, because one default is all it takes.
  const adapters = [dead(deadFetch()), dead(httpErrorFetch(403)), dead(httpErrorFetch(500))];
  for (const adapter of adapters) {
    const r = await checkSolanaToken(USDC, { adapter });
    for (const [field, f] of Object.entries(r)) {
      if (f.known) continue;
      assert.equal(f.value, null, `${field}: an unestablished field must be null, not ${JSON.stringify(f.value)}`);
      assert.ok(!('note' in f), `${field}: an unknown must not carry a reassuring note`);
    }
    assert.equal(r.mintAuthority.known, false);
    assert.equal(r.walletConcentrationBps.known, false);
    assert.equal(r.topAccounts.known, false);
  }
});

test('a non-existent account is a sourced false for isMint, but never a sourced authority', async () => {
  // The node ANSWERED and said nothing is there: isMint is genuinely false. The authorities,
  // however, were still never read, and must stay unknown rather than inheriting that negative.
  const fetchImpl = async (_u, init) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { context: { slot: 1 }, value: null } }) });
  const r = await checkSolanaToken(USDC, { adapter: createSolanaAdapter({ url: 'fixture://empty', fetchImpl, backoffMs: 0 }) });
  assert.equal(r.isMint.known, true);
  assert.equal(r.isMint.value, false);
  assert.equal(r.mintAuthority.known, false, 'an absent account does not establish an absent authority');
  assert.equal(r.freezeAuthority.known, false);
  assert.equal(r.supply.known, false, 'an absent account must NOT report supply 0');
  assert.equal(r.supply.value, null);
});

test('an account owned by the wrong program is reported as such, not decoded anyway', async () => {
  const fetchImpl = async (_u, init) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { context: { slot: 1 }, value: { owner: '11111111111111111111111111111111', data: ['', 'base64'] } } }) });
  const r = await checkSolanaToken(USDC, { adapter: createSolanaAdapter({ url: 'fixture://wrong', fetchImpl, backoffMs: 0 }) });
  assert.equal(r.mintAuthority.known, false);
  assert.match(r.mintAuthority.reason, /not an SPL mint/);
  assert.equal(r.isMint.known, false, 'we cannot say it is not a mint elsewhere — only that this account is not one here');
});

// ------------------------------------------------------------------ concentration honesty

test('a pool vault is marked program-derived and excluded from wallet concentration', async () => {
  const fx = loadSolanaFixture('solana-holders-pool');
  const adapter = on('solana-holders-pool');
  const r = await checkSolanaToken(fx._meta.mint, { adapter });

  const rows = r.topAccounts.value;
  assert.equal(rows.length, 4);
  const vault = rows[0];
  assert.equal(vault.owner, fx._meta.poolAuthority);
  assert.equal(vault.ownerKind, 'program-derived', 'the largest account is the pool, not a whale');
  assert.equal(vault.ownerLabel, 'Raydium AMM v4');
  assert.match(vault.ownerNote, /off the ed25519 curve/);
  for (const row of rows.slice(1)) assert.equal(row.ownerKind, 'wallet');

  // 40% pool + 10% + 5% + 1% wallets, of a 1e15 base-unit supply.
  assert.equal(r.programControlledBps.value, 4000);
  assert.equal(r.walletConcentrationBps.value, 1600);
  assert.match(r.walletConcentrationBps.note, /Program-controlled balances .* are excluded/s);
  assert.match(r.walletConcentrationBps.note, /LOWER BOUND/);
  assert.deepEqual(r.ownerResolution.value, { resolved: 4, total: 4 });
  assert.match(r.topAccounts.note, /not a holder list/);
});

test('an unresolvable owner forces concentration to unknown — a ranking is not a distribution', async () => {
  const fx = loadSolanaFixture('solana-holders-unresolved');
  const r = await checkSolanaToken(fx._meta.mint, { adapter: on('solana-holders-unresolved') });

  assert.equal(r.topAccounts.known, true, 'the raw ranking is still a real observation');
  assert.equal(r.topAccounts.value.at(-1).ownerKind, 'unresolved');
  assert.equal(r.walletConcentrationBps.known, false, 'a partial owner set must not be published as concentration');
  assert.equal(r.walletConcentrationBps.value, null);
  assert.match(r.walletConcentrationBps.reason, /1 of 4 account owners could not be resolved/);
  assert.equal(r.programControlledBps.known, false);
  assert.deepEqual(r.ownerResolution.value, { resolved: 3, total: 4 });
});

test('an empty largest-accounts list is not a zero-concentration finding', async () => {
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: [] } }) };
  };
  const adapter = createSolanaAdapter({ url: 'fixture://empty-list', fetchImpl, backoffMs: 0 });
  const r = await checkSolanaTopHolders(USDC, { adapter, supply: 1000n, supplyCall: 'test' });
  assert.equal(r.topAccounts.known, true);
  assert.deepEqual(r.topAccounts.value, []);
  assert.equal(r.walletConcentrationBps.known, false, 'no accounts is not 0% concentration');
  assert.equal(r.walletConcentrationBps.value, null);
  assert.match(r.walletConcentrationBps.reason, /no token accounts/);
});

test('without an established supply, shares are unknown rather than assumed', async () => {
  const r = await checkSolanaTopHolders(loadSolanaFixture('solana-holders-pool')._meta.mint, {
    adapter: on('solana-holders-pool'),   // supply deliberately not passed
  });
  assert.equal(r.topAccounts.known, true);
  assert.equal(r.topAccounts.value[0].shareBps, null);
  assert.equal(r.walletConcentrationBps.known, false);
  assert.match(r.walletConcentrationBps.reason, /total supply was not established/);
});

// ------------------------------------------------------------------ metadata

test('a mint with no metadata account reports that as a finding, not as "immutable"', async () => {
  // The PDA is unrecorded in the BONK fixture only for a foreign mint, so drive it directly:
  // the node answers "no account here", which is knowable, while mutability is not.
  const fetchImpl = async (_u, init) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { context: { slot: 1 }, value: null } }) });
  const adapter = createSolanaAdapter({ url: 'fixture://nometa', fetchImpl, backoffMs: 0 });
  const r = await checkSolanaMetadata(USDC, { adapter });
  assert.equal(r.metadataAccount.known, true);
  assert.equal(r.metadataAccount.value, null, 'the absence itself is the established fact');
  assert.equal(r.metadataMutable.known, false, 'no metadata account is NOT an immutable token');
  assert.equal(r.metadataMutable.value, null);
  assert.equal(r.updateAuthority.known, false);
  assert.match(r.metadataMutable.reason, /no Metaplex metadata account/);
});

test('metadata that does not parse as v1 is unknown, not a half-read struct', async () => {
  const fetchImpl = async (_u, init) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { context: { slot: 1 }, value: { owner: 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s', data: [Buffer.from(new Uint8Array(80).fill(7)).toString('base64'), 'base64'] } } }) });
  const adapter = createSolanaAdapter({ url: 'fixture://badmeta', fetchImpl, backoffMs: 0 });
  const r = await checkSolanaMetadata(USDC, { adapter });
  assert.equal(r.metadataMutable.known, false);
  assert.match(r.metadataMutable.reason, /did not parse as Token Metadata v1/);
});

// ------------------------------------------------------------------ adapter contract

test('remote failures never throw; configuration and programmer errors always do', async () => {
  // Remote: a typed failure, visible in the report.
  const adapter = dead(deadFetch('boom'));
  const res = await adapter.call('getSlot', []);
  assert.equal(res.ok, false);
  assert.match(res.error, /boom/);
  assert.equal(await adapter.getProgramAccounts(TOKEN_PROGRAM_ID).then((r) => r.ok), false);

  // Configuration: unset env is a bug in the operator's setup, not a fact about Solana.
  assert.throws(() => solanaRpcUrl({}), /SOLANA_RPC is not set/);
  assert.throws(() => createSolanaAdapter({ env: {} }), /SOLANA_RPC is not set/);

  // Programmer: a bad address must never reach the wire.
  assert.throws(() => adapter.getAccountInfo('nope'), /not a base58 32-byte Solana address/);
  assert.throws(() => adapter.getTokenSupply('0xdeadbeef'), /not a base58/);
  assert.throws(() => adapter.getMultipleAccounts(new Array(101).fill(USDC)), /at most 100/);
  await assert.rejects(() => checkSolanaToken(USDC, {}), /requires an adapter/);
  await assert.rejects(() => checkSolanaMintAuthority('nope', { adapter }), /not a base58/);
});

test('a JSON-RPC 429 inside an HTTP 200 is retried, not reported as the chain\'s answer', async () => {
  // The public mainnet endpoint's per-method limit looks like a successful HTTP response.
  // Treating it as definite would report "we were refused" as though the chain had spoken.
  const fetchImpl = rateLimitedFetch();
  const adapter = createSolanaAdapter({ url: 'fixture://429', fetchImpl, retries: 2, backoffMs: 0 });
  const res = await adapter.getTokenSupply(USDC);
  assert.equal(res.ok, false);
  assert.equal(fetchImpl.count(), 3, 'a rate limit must be retried across every attempt');
  assert.match(res.error, /429/);
});

test('a definite RPC error is NOT retried — the node gave an answer', async () => {
  let seen = 0;
  const fetchImpl = async (_u, init) => {
    seen++;
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: JSON.parse(init.body).id, error: { code: -32602, message: 'Invalid param' } }) };
  };
  const adapter = createSolanaAdapter({ url: 'fixture://bad', fetchImpl, retries: 3, backoffMs: 0 });
  const res = await adapter.getTokenSupply(USDC);
  assert.equal(res.ok, false);
  assert.equal(seen, 1, 'retrying a definite error wastes a node\'s time and changes nothing');
});

test('a malformed address to checkSolanaToken yields a full report of unknowns, not a throw', async () => {
  // The one entry point a CLI hands raw user input to. Every field still obeys the contract.
  const r = await checkSolanaToken('0xnot-a-solana-address', { adapter: on('solana-usdc') });
  for (const field of SOLANA_FIELDS) {
    if (field === 'chain') continue;
    assert.equal(r[field].known, false, `${field} must be unknown for a malformed mint`);
    assert.equal(r[field].value, null);
  }
  assert.match(r.mint.reason, /not a base58 32-byte Solana address/);
});

test('the owner resolution is batched — one getMultipleAccounts per stage, not one per account', async () => {
  const fetchImpl = fixtureFetch('solana-holders-pool');
  const adapter = createSolanaAdapter({ url: 'fixture://batched', fetchImpl, backoffMs: 0 });
  await checkSolanaTopHolders(loadSolanaFixture('solana-holders-pool')._meta.mint, { adapter, supply: 1000000000000000n });
  const batched = fetchImpl.calls.filter((c) => c.startsWith('getMultipleAccounts'));
  assert.equal(batched.length, 2, 'token accounts in one call, their owners in a second');
});

test('the public entry point re-exports the Solana surface', async () => {
  const api = await import('../src/index.mjs');
  for (const fn of ['createSolanaAdapter', 'checkSolanaToken', 'checkSolanaMintAuthority',
    'checkSolanaFreezeAuthority', 'checkSolanaSupply', 'checkSolanaMetadata',
    'checkSolanaTopHolders', 'base58Decode', 'base58Encode', 'isOnCurve', 'metadataPda']) {
    assert.equal(typeof api[fn], 'function', `${fn} must be importable from the package root`);
  }
  // And the EVM surface must still be there — this file is append-only for a reason.
  assert.equal(typeof api.checkContract, 'function');
  assert.equal(typeof api.createEvmAdapter, 'function');
});
