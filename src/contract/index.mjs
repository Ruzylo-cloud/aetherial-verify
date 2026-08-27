/**
 * Contract-level checks for an EVM token address, composed into one report.
 *
 * Every field returned is a `sourced()` or an `unknown()` from ../sources/index.mjs. Nothing
 * here ever reports `false` or `0` to mean "we could not check". The checks live in sibling
 * modules — mint.mjs, freeze.mjs, proxy.mjs, ownership.mjs, tax.mjs, honeypot.mjs — and each
 * is independently callable; this file's only job is to run them against one address, share
 * the single eth_getCode between the bytecode checks, and merge the fields.
 *
 * TWO CAVEATS THAT APPLY TO THE WHOLE REPORT:
 *
 * 1. Bytecode selector scanning is a HEURISTIC. It tells you a 4-byte sequence appears in the
 *    deployed bytecode. It does NOT tell you the function is reachable, how it is permissioned,
 *    or that its absence means the capability is absent.
 * 2. If `upgradeable.value.detected` is true, every bytecode-derived field below describes the
 *    PROXY, which typically holds no application logic at all. The report says so in
 *    `scanTarget`, and the honest next step is to re-run against the implementation address.
 *
 * The simulation checks (tax, honeypot) are off by default. They cost several extra RPC round
 * trips, need an endpoint exposing eth_simulateV1 to say anything useful, and one of them
 * writes nothing but `unknown` on a typical free public node. Pass `simulate: true` to run
 * them; the report then carries the reason they could not answer, which is itself a finding.
 */

import { sourced, unknown, fullyKnown, explain } from '../sources/index.mjs';
import { isAddress } from '../adapters/evm.mjs';
import { fetchCode, hasBytecode } from './scan.mjs';
import { checkMintAuthority } from './mint.mjs';
import { checkFreeze } from './freeze.mjs';
import { checkProxy } from './proxy.mjs';
import { checkOwnership } from './ownership.mjs';
import { checkTransferTax, transferTaxHeuristic } from './tax.mjs';
import { simulateHoneypot } from './honeypot.mjs';

export {
  SIGNATURES, scanSelectors, selectorsFor, heuristicField, fetchCode, hasBytecode,
  EIP1967_IMPLEMENTATION_SLOT, EIP1967_ADMIN_SLOT, EIP1967_BEACON_SLOT, EIP1822_PROXIABLE_SLOT,
  ZEPPELINOS_IMPLEMENTATION_SLOT, ZEPPELINOS_ADMIN_SLOT,
} from './scan.mjs';
export { checkMintAuthority } from './mint.mjs';
export { checkFreeze } from './freeze.mjs';
export { checkProxy } from './proxy.mjs';
export { checkOwnership } from './ownership.mjs';
export { checkTransferTax, transferTaxHeuristic } from './tax.mjs';
export { simulateHoneypot } from './honeypot.mjs';

/** The fields a full report always carries, so a caller can assert on the shape. */
export const CONTRACT_FIELDS = [
  'address', 'chain', 'isContract', 'scanTarget',
  'mintAuthority', 'minterRole', 'pausable', 'pausedNow', 'blacklist', 'transferTaxDetected',
  'upgradeable', 'owner', 'ownershipRenounced', 'ownerIsContract',
];

/** The two extra fields produced only when `simulate: true`. */
export const SIMULATION_FIELDS = ['transferTax', 'honeypot'];

/**
 * Run every contract-level check against one address.
 *
 * CHECKS: is-contract, mint capability, minter roles, pausability, current pause state,
 * blacklist capability, proxy upgradeability (EIP-1967 + EIP-1822), ownership and the owner's
 * account type, and — under `simulate` — measured transfer tax and the honeypot signature.
 * CANNOT determine: off-chain admin policy (whether an owning multisig is honest), source-code
 * verification status, or the behaviour of a proxy's implementation unless you re-run this
 * against `upgradeable.value.implementation`.
 *
 * @param {string} address
 * @param {object} opts
 * @param {object} opts.adapter    - an evm.mjs adapter (required)
 * @param {string} [opts.chain]    - defaults to the adapter's chain
 * @param {string} [opts.block]    - defaults to 'latest'
 * @param {boolean} [opts.simulate] - run the tax and honeypot simulations
 * @returns {Promise<Record<string, object>>} every field is sourced() or unknown()
 * @throws {Error} for a missing adapter — a programmer error. Chain failures never throw.
 */
export async function checkContract(address, opts = {}) {
  const { adapter, chain, block = 'latest', simulate = false } = opts;
  if (!adapter) throw new Error('checkContract requires an adapter');
  const net = chain ?? adapter.chain ?? 'evm';

  // A malformed address is a programmer error at every other entry point in this library. It
  // is tolerated here alone, because checkContract is what a CLI hands raw user input to, and
  // a report of unknowns is more useful to that caller than a stack trace.
  if (!isAddress(address)) {
    const reason = `"${address}" is not a 20-byte hex address`;
    const bad = (f) => unknown(`${f}: ${reason}`, { call: 'input validation' });
    const out = { address: unknown(reason, { call: 'input validation' }), chain: sourced(net, { call: 'caller-supplied' }) };
    for (const f of CONTRACT_FIELDS.slice(2)) out[f] = bad(f);
    if (simulate) for (const f of SIMULATION_FIELDS) out[f] = bad(f);
    return out;
  }

  const out = {
    address: sourced(address.toLowerCase(), { call: 'caller-supplied' }),
    chain: sourced(net, { call: 'caller-supplied' }),
  };

  // --- isContract, and the one bytecode fetch every scan-based check shares -----------------
  const fetched = await fetchCode(address, { adapter, chain, block });
  const codeCall = fetched.call;
  const code = fetched.ok ? fetched.code : undefined;

  if (!fetched.ok) {
    out.isContract = unknown(`isContract: ${fetched.error}`, { call: codeCall });
  } else {
    out.isContract = sourced(hasBytecode(code), {
      call: codeCall,
      note: `Deployed bytecode is ${Math.max(0, (code.length - 2) / 2)} bytes. ` +
        `false here means EOA or not-yet-deployed at this block; it does not rule out a ` +
        `contract deployed later to the same address via CREATE2.`,
    });
  }

  // Each check is handed the code we already have (or the explicit failure), so none of them
  // re-fetches and none of them can disagree with `isContract` about what the code was.
  const shared = { adapter, chain: net, block, code, codeCall };
  const [mint, freeze, proxy, ownership] = await Promise.all([
    checkMintAuthority(address, shared),
    checkFreeze(address, shared),
    checkProxy(address, { adapter, chain: net, block }),
    checkOwnership(address, { adapter, chain: net, block }),
  ]);
  Object.assign(out, mint, freeze, proxy, ownership);

  // The offline tax heuristic lives in the always-on report; the MEASURED tax is a simulation
  // and appears only under `simulate`. They are different fields because they are different
  // kinds of claim, and merging them would let a scan masquerade as a measurement.
  out.transferTaxDetected = fetched.ok && hasBytecode(code)
    ? transferTaxHeuristic(code, codeCall)
    : unknown(
        `transferTaxDetected: ${fetched.ok ? `no deployed bytecode at ${address} — nothing to scan` : `bytecode unavailable (${fetched.error})`}`,
        { call: codeCall }
      );

  // --- scanTarget: say out loud whose bytecode the heuristics actually read -----------------
  const impl = out.upgradeable.known ? out.upgradeable.value.implementation : null;
  // With the proxy slots unread we cannot say whose logic was scanned, and claiming it was
  // the token's would be the same class of error as reporting a proxy's clean scan as a
  // finding — so the target itself becomes unknown.
  if (!out.upgradeable.known) {
    out.scanTarget = unknown(
      `scanTarget: the proxy slots could not be read (${out.upgradeable.reason}), so whether ` +
      `the bytecode at ${address.toLowerCase()} is this token's logic or a dispatcher for ` +
      `someone else's is undetermined.`,
      { call: out.upgradeable.call }
    );
  } else out.scanTarget = impl
    ? sourced(
        { scanned: address.toLowerCase(), logicLivesAt: impl },
        {
          call: out.upgradeable.call,
          note: `This address is a PROXY. Every bytecode-derived field in this report ` +
            `(mintAuthority, minterRole, pausable, blacklist) was scanned against the proxy's ` +
            `own code, which holds essentially no application logic. Re-run checkContract ` +
            `against ${impl} to inspect the implementation. Do not read those fields as ` +
            `findings about the token's behaviour.`,
        }
      )
    : sourced(
        { scanned: address.toLowerCase(), logicLivesAt: address.toLowerCase() },
        {
          call: codeCall,
          note: `No standard proxy slot was set, so the bytecode scanned is treated as the ` +
            `token's own logic. A bespoke or diamond proxy would defeat that assumption.`,
        }
      );

  // --- proxy demotion: a negative scan of a dispatcher's bytecode establishes nothing -------
  // Base USDC is the case that forces this. Its proxy is a delegatecall stub: scan it and you
  // find no mint, no pause, no blacklist — while the implementation carries all three. Left
  // as `detected: false` that reads as "this regulated stablecoin cannot freeze you", which is
  // both false and exactly the class of claim this library refuses to make. POSITIVES survive
  // demotion untouched: a selector dispatched by code really deployed at this address is a
  // real finding, whatever the address also delegates to.
  if (impl) {
    for (const field of ['mintAuthority', 'minterRole', 'pausable', 'blacklist', 'transferTaxDetected']) {
      const f = out[field];
      if (f && f.known && f.value && f.value.detected === false) {
        out[field] = unknown(
          `${field}: the bytecode at ${address.toLowerCase()} is a proxy dispatcher, so scanning ` +
          `it establishes nothing about the token's behaviour. Re-run against the ` +
          `implementation at ${impl}.`,
          { call: f.call }
        );
      }
    }
  }

  if (!simulate) return out;

  // --- simulations: expensive, node-dependent, and honest about both ------------------------
  const [tax, honeypot] = await Promise.all([
    checkTransferTax(address, { adapter, chain: net, block }),
    simulateHoneypot(address, { adapter, chain: net, block }),
  ]);
  Object.assign(out, tax, honeypot);

  return out;
}

/** Convenience re-exports so a consumer of this module never needs two imports. */
export { fullyKnown, explain };

export default checkContract;
