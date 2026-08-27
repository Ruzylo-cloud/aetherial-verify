/**
 * LP disposition: burned, locked, or freely held — and, crucially, a fourth answer.
 *
 * The three-way distinction is the point. Most scanners collapse it into a boolean
 * ("LP locked: false"), which reads to a buyer as "the deployer can pull the rug" when it
 * may equally mean "we do not recognise the contract holding it". Those are different
 * claims and only one of them is ever established by the reads below.
 *
 * So the classifier emits one of:
 *   'burned'        — the LP sits at 0x0 / 0x…dead. Irreversible, and provable by balanceOf.
 *   'locked'        — the LP sits in a locker contract we recognise BY ADDRESS.
 *   'freely-held'   — the LP sits at an address the caller told us is the deployer.
 *   'unidentified'  — the LP sits somewhere we cannot name. NOT a synonym for unlocked.
 * Mixed dispositions report every component with its proportion; nothing is rounded away.
 *
 * WHAT THIS CANNOT DETERMINE, stated in the note on every result:
 *  - Lock EXPIRY. A position unlocking tomorrow reads identically to a five-year lock.
 *  - Lockers not on the registry. They read as `unidentified`, never as "not locked".
 *  - Whether an unidentified holder is a treasury multisig, a bridge, or a deployer EOA.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { ZERO_ADDRESS, DEAD_ADDRESS, normalizeAddress } from '../util/abi.mjs';
import { readUint, readBalance } from './pools.mjs';

/** Proportion as a plain number, computed from BigInts at 1e9 precision. Display only. */
function proportion(part, whole) {
  if (whole === 0n) return null;
  return Number((part * 1_000_000_000n) / whole) / 1e9;
}

/**
 * Read the LP disposition of one V2 pair.
 *
 * @param {object} adapter EVM adapter (createEvmAdapter shape)
 * @param {string} pair LP token address (a V2 pair IS its own LP ERC-20)
 * @param {object} venues venue registry for the chain (supplies the locker list)
 * @param {object} [opts]
 * @param {string} [opts.deployer] address the caller believes deployed the token; enables
 *   the 'freely-held' verdict. Without it, deployer-held LP is honestly `unidentified`.
 * @returns {Promise<{lpTotalSupply: object, lpDisposition: object}>} both provenance fields
 */
export async function readLpDisposition(adapter, pair, venues, opts = {}) {
  const at = new Date().toISOString();
  const call = (what) => `${what} on LP token ${pair}`;

  const supply = await readUint(adapter, pair, 'totalSupply()');
  if (!supply.ok) {
    const reason = `LP totalSupply() could not be read: ${supply.error}`;
    return {
      lpTotalSupply: unknown(reason, { call: call('totalSupply()'), at }),
      lpDisposition: unknown(`burn/lock share is a proportion of LP supply, and ${reason}`, { call: call('totalSupply()'), at }),
    };
  }
  if (supply.value === 0n) {
    // A real zero, read successfully. It is still not a disposition: there is no LP to
    // burn or lock, so any percentage would be a division by zero dressed up as a finding.
    return {
      lpTotalSupply: sourced('0', { call: call('totalSupply()'), at, note: 'read successfully and genuinely zero — no LP tokens exist for this pair' }),
      lpDisposition: unknown('LP supply is zero, so "share burned" and "share locked" are undefined — not 0%', { call: call('totalSupply()'), at }),
    };
  }
  const total = supply.value;

  // --- burned -----------------------------------------------------------------------
  let burned = 0n;
  const burnReadErrors = [];
  for (const sink of [ZERO_ADDRESS, DEAD_ADDRESS]) {
    const b = await readBalance(adapter, pair, sink);
    if (b.ok) burned += b.value;
    else burnReadErrors.push(`${sink}: ${b.error}`);
  }

  // --- locked -----------------------------------------------------------------------
  let locked = 0n;
  const lockerHits = [];
  const lockerReadErrors = [];
  for (const locker of venues.lockers) {
    const b = await readBalance(adapter, pair, locker.address);
    if (!b.ok) { lockerReadErrors.push(`${locker.name}: ${b.error}`); continue; }
    if (b.value > 0n) {
      locked += b.value;
      lockerHits.push({ locker: locker.name, address: locker.address, raw: b.value.toString(), share: proportion(b.value, total) });
    }
  }

  // --- deployer (only if the caller supplied one) ------------------------------------
  const deployer = normalizeAddress(opts.deployer ?? '');
  let deployerHeld = null;
  let deployerError = null;
  if (deployer) {
    const b = await readBalance(adapter, pair, deployer);
    if (b.ok) deployerHeld = b.value; else deployerError = b.error;
  }

  // If neither the burn sinks nor a single locker could be read, we established nothing.
  if (burnReadErrors.length === 2 && lockerReadErrors.length === venues.lockers.length && venues.lockers.length > 0) {
    return {
      lpTotalSupply: sourced(total.toString(), { call: call('totalSupply()'), at }),
      lpDisposition: unknown(
        `every balanceOf() read against the LP token failed (${[...burnReadErrors, ...lockerReadErrors].join('; ')}) — ` +
        'burn and lock status were NOT established, which is not the same as "not burned"',
        { call: call('balanceOf(sink|locker)'), at }
      ),
    };
  }

  const identified = burned + locked + (deployerHeld ?? 0n);
  const unidentified = total > identified ? total - identified : 0n;

  const classes = [];
  if (burned > 0n) classes.push('burned');
  if (locked > 0n) classes.push('locked');
  if (deployerHeld !== null && deployerHeld > 0n) classes.push('freely-held');
  if (unidentified > 0n) classes.push('unidentified');
  const classification = classes.length === 0 ? 'unidentified' : classes.length === 1 ? classes[0] : `mixed:${classes.join('+')}`;

  const caveats = [
    'A share of 0 for lockers means "none of the lockers we know about hold this LP" — it does NOT mean the LP is unlocked.',
    'Lock EXPIRY is not read: a lock ending tomorrow scores identically to a five-year lock.',
    '"unidentified" LP may sit in a locker outside our registry, a treasury multisig, a bridge, or a deployer wallet. It is not assumed safe or unsafe.',
  ];
  if (!deployer) caveats.push('No deployer address was supplied, so LP held by the deployer cannot be separated from other unidentified holders.');
  if (deployerError) caveats.push(`Deployer balance read failed (${deployerError}); its LP, if any, is counted as unidentified.`);
  if (burnReadErrors.length) caveats.push(`PARTIAL: ${burnReadErrors.length} of 2 burn-sink reads failed (${burnReadErrors.join('; ')}), so the burned share is a LOWER BOUND.`);
  if (lockerReadErrors.length) caveats.push(`PARTIAL: ${lockerReadErrors.length} of ${venues.lockers.length} locker reads failed, so the locked share is a LOWER BOUND.`);
  if (venues.lockers.length === 0) caveats.push('No locker contracts are registered for this chain at all, so "locked" could not be tested here — treat lockedShare as unmeasured, not as zero.');

  return {
    lpTotalSupply: sourced(total.toString(), { call: call('totalSupply()'), at }),
    lpDisposition: sourced(
      {
        classification,
        burnedRaw: burned.toString(),
        burnedShare: proportion(burned, total),
        lockedRaw: locked.toString(),
        lockedShare: venues.lockers.length === 0 ? null : proportion(locked, total),
        lockersChecked: venues.lockers.map((l) => l.name),
        lockersHolding: lockerHits,
        deployerHeldRaw: deployerHeld === null ? null : deployerHeld.toString(),
        deployerHeldShare: deployerHeld === null ? null : proportion(deployerHeld, total),
        unidentifiedRaw: unidentified.toString(),
        unidentifiedShare: proportion(unidentified, total),
      },
      { call: call(`totalSupply() + balanceOf() x ${2 + venues.lockers.length + (deployer ? 1 : 0)}`), at, note: caveats.join(' ') }
    ),
  };
}
