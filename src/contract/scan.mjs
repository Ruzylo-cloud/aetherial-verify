/**
 * Shared internals for the contract checks: signature sets, bytecode selector scanning,
 * and the two storage-word helpers every proxy/ownership path needs.
 *
 * This module exists so that mint.mjs, freeze.mjs, tax.mjs and friends scan bytecode the
 * SAME way. When the scan is duplicated per check it drifts, and a drifted heuristic that
 * still emits a confident-looking `sourced()` is exactly the failure mode this library is
 * built to prevent.
 *
 * THE BIG CAVEAT, stated once here and repeated in every note this module emits:
 * bytecode selector scanning is a HEURISTIC. It tells you a 4-byte sequence appears in the
 * deployed bytecode. It does NOT tell you the function is reachable, that it is permissioned
 * the way you assume, or that its absence means the capability is absent. A proxy's bytecode
 * contains almost no selectors — the logic lives in the implementation.
 */

import { sourced } from '../sources/index.mjs';
import { selector, keccak256Utf8 } from '../util/keccak.mjs';

/** EIP-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1. */
export const EIP1967_IMPLEMENTATION_SLOT =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** EIP-1967 admin slot: keccak256("eip1967.proxy.admin") - 1. */
export const EIP1967_ADMIN_SLOT =
  '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
/** EIP-1967 beacon slot: keccak256("eip1967.proxy.beacon") - 1. */
export const EIP1967_BEACON_SLOT =
  '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
/** EIP-1822 (UUPS "PROXIABLE") slot: keccak256("PROXIABLE"), used directly, not minus one. */
export const EIP1822_PROXIABLE_SLOT = keccak256Utf8('PROXIABLE');
/**
 * The pre-EIP-1967 OpenZeppelin ("zeppelinos") slots, hashed WITHOUT the minus one.
 *
 * These are not historical trivia. Circle's FiatTokenProxy — USDC on Ethereum, Base and
 * everywhere else — predates EIP-1967 and still keeps its implementation here. A checker that
 * reads only the 1967 slots reports the largest stablecoin on the chain as non-upgradeable.
 */
export const ZEPPELINOS_IMPLEMENTATION_SLOT = keccak256Utf8('org.zeppelinos.proxy.implementation');
export const ZEPPELINOS_ADMIN_SLOT = keccak256Utf8('org.zeppelinos.proxy.admin');

/** Signature sets. Selectors are DERIVED from these strings at runtime — never hardcoded. */
export const SIGNATURES = {
  mint: [
    'mint(address,uint256)', 'mint(uint256)', 'mint(address)',
    'mintTo(address,uint256)', 'mintTo(address)',
    'issue(uint256)', 'mint(address,uint256,bytes)',
  ],
  // Minting is frequently gated by a role rather than an owner. The role-admin surface is a
  // separate finding from the mint entrypoint itself, so it gets its own set.
  minterRole: [
    'MINTER_ROLE()', 'hasRole(bytes32,address)', 'grantRole(bytes32,address)',
    'getRoleMember(bytes32,uint256)', 'addMinter(address)', 'isMinter(address)',
    'setMinter(address)', 'setMinter(address,bool)', 'masterMinter()',
    'configureMinter(address,uint256)', 'minterAllowance(address)',
  ],
  pausable: ['pause()', 'unpause()', 'paused()', 'setPaused(bool)', 'freeze()', 'unfreeze()'],
  blacklist: [
    'blacklist(address)', 'unBlacklist(address)', 'isBlacklisted(address)',
    'addBlackList(address)', 'removeBlackList(address)', 'isBlackListed(address)',
    'getBlackListStatus(address)', 'blocklist(address)', 'isBlocked(address)',
    'setBlacklist(address,bool)', 'addToBlacklist(address)', 'setBotStatus(address,bool)',
    'setBots(address[],bool)', 'isBot(address)',
  ],
  transferTax: [
    '_taxFee()', '_liquidityFee()', 'setTaxFeePercent(uint256)', 'setLiquidityFeePercent(uint256)',
    'setFees(uint256,uint256)', 'setBuyFee(uint256)', 'setSellFee(uint256)',
    'swapAndLiquify(uint256)', 'setSwapAndLiquifyEnabled(bool)',
    'reflectionFromToken(uint256,bool)', 'tokenFromReflection(uint256)', 'deliver(uint256)',
    'excludeFromFee(address)', 'isExcludedFromFee(address)', '_maxTxAmount()',
    'setTaxWallet(address)', 'setMarketingWallet(address)',
  ],
  ownership: ['owner()', 'getOwner()', 'renounceOwnership()', 'transferOwnership(address)'],
};

/** Map every signature in a set to its 4-byte selector (no 0x prefix). */
export function selectorsFor(signatures) {
  // selector() returns a 0x-prefixed string; bytecode scanning needs the bare 4 bytes.
  return signatures.map((sig) => ({ sig, sel: selector(sig).slice(2).toLowerCase() }));
}

/**
 * Scan deployed bytecode for the 4-byte selectors of a signature set.
 *
 * CHECKS: whether each selector's bytes occur in the bytecode, and whether the occurrence is
 * immediately preceded by PUSH4 (0x63) — the shape the Solidity dispatcher emits, which is a
 * materially stronger signal than a bare byte-sequence match.
 * CANNOT determine: reachability, permissions, or absence. A bare (non-PUSH4) match may be a
 * coincidental byte run inside constant data. No match is NOT proof the capability is absent.
 *
 * @param {string} code 0x-prefixed deployed bytecode
 * @param {{sig:string,sel:string}[]} candidates
 */
export function scanSelectors(code, candidates) {
  const hex = String(code).slice(2).toLowerCase();
  const dispatched = [];
  const present = [];
  for (const { sig, sel } of candidates) {
    if (hex.includes('63' + sel)) { dispatched.push(sig); present.push(sig); }
    else if (hex.includes(sel)) { present.push(sig); }
  }
  return { dispatched, present, weakOnly: present.filter((s) => !dispatched.includes(s)) };
}

/**
 * Build a heuristic bytecode field with an honest note.
 *
 * Note the shape of the value: `detected` is only ever set from an actual scan of actual
 * bytecode. Callers must never reach this function when the bytecode could not be fetched —
 * they emit `unknown()` instead. That split is what keeps "no mint selector found" from
 * being written the same way as "we never saw the code".
 */
export function heuristicField(code, signatures, callDesc, extraNote = '') {
  const scan = scanSelectors(code, selectorsFor(signatures));
  const note =
    `HEURISTIC — 4-byte selector scan of deployed bytecode. A match means the selector bytes ` +
    `appear (PUSH4-dispatched matches are the strong signal; bare matches may be coincidental ` +
    `constant data). It does NOT establish that the function is reachable or how it is ` +
    `permissioned. Absence of a match is NOT proof the capability is absent — non-standard ` +
    `names, assembly dispatch, and proxied logic all evade this scan. Confirm by simulation ` +
    `(eth_call / trace) against a real transaction before relying on it.` +
    (extraNote ? ` ${extraNote}` : '');

  return sourced(
    {
      detected: scan.dispatched.length > 0,
      confidence: scan.dispatched.length > 0 ? 'medium' : (scan.weakOnly.length > 0 ? 'low' : 'none'),
      dispatchedSignatures: scan.dispatched,
      weakMatches: scan.weakOnly,
    },
    { call: callDesc, note }
  );
}

/** A 32-byte storage word is "empty" when it is all zeroes. */
export function slotIsEmpty(word) {
  return /^0x0*$/.test(String(word || '0x'));
}

/** Right-most 20 bytes of a 32-byte storage word, as a lowercase address. */
export function addressFromWord(word) {
  const hex = String(word).slice(2).padStart(64, '0');
  return ('0x' + hex.slice(24)).toLowerCase();
}

/** True for returndata that carries no words at all — the shape a missing function gives. */
export function isEmptyReturn(data) {
  const body = String(data ?? '0x').replace(/^0x/, '');
  return body.length < 64;
}

/**
 * Fetch deployed bytecode once, in the shape every bytecode check needs.
 *
 * Checks share this rather than each calling eth_getCode: on a public node the code of a
 * large token is tens of kilobytes, and four independent fetches of it is both slow and a
 * chance for the four checks to disagree about what the code was.
 *
 * @returns {{ok:true,code:string,call:string}|{ok:false,error:string,call:string}}
 */
export async function fetchCode(address, { adapter, chain, block = 'latest' }) {
  const net = chain ?? adapter.chain ?? 'evm';
  const call = `eth_getCode(${address}, ${block}) on ${net}`;
  const res = await adapter.getCode(address, block);
  if (!res.ok) return { ok: false, error: res.error, call };
  return { ok: true, code: String(res.result || '0x'), call };
}

/** "0x" (or "0x0") is what a node returns for an EOA or an undeployed address. */
export function hasBytecode(code) {
  return typeof code === 'string' && code !== '0x' && code !== '0x0' && code.length > 2;
}
