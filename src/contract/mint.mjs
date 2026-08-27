/**
 * Mint authority — can this token's supply be inflated after the fact?
 *
 * Two separate facts are reported, because collapsing them loses information a reader needs:
 *   `mintAuthority`  — is there a mint entrypoint in the bytecode at all?
 *   `minterRole`     — is there a role/allowance surface that hands minting to an address
 *                      other than the owner (AccessControl, masterMinter, addMinter)?
 * A token can have the second without the first appearing under a name we know, and a token
 * can have the first gated behind a role we cannot enumerate. Reporting one number for both
 * would be a guess dressed as a finding.
 *
 * Deliberately NOT reported: a boolean "supply can be inflated". We cannot establish that
 * from bytecode. What we can establish is whether the machinery is present.
 */

import { unknown } from '../sources/index.mjs';
import { isAddress } from '../adapters/evm.mjs';
import { SIGNATURES, heuristicField, fetchCode, hasBytecode } from './scan.mjs';

/**
 * CHECKS: presence of mint-shaped and minter-role-shaped selectors in deployed bytecode.
 * CANNOT determine: who may call them, whether a cap exists, whether the entrypoint is
 * reachable, or whether a token with no match is genuinely fixed-supply.
 *
 * @param {string} address
 * @param {{adapter:object, chain?:string, block?:string, code?:string, codeCall?:string}} opts
 * @returns {Promise<{mintAuthority:object, minterRole:object}>} both sourced() or unknown()
 * @throws {Error} for a malformed address or a missing adapter — programmer errors, not chain facts.
 */
export async function checkMintAuthority(address, opts = {}) {
  if (!isAddress(address)) throw new Error(`checkMintAuthority: "${address}" is not a 20-byte hex address`);
  const { chain, block = 'latest' } = opts;
  const net = chain ?? opts.adapter?.chain ?? 'evm';

  let code = opts.code;
  let codeCall = opts.codeCall;
  if (code === undefined) {
    if (!opts.adapter) throw new Error('checkMintAuthority requires an adapter or a `code` string');
    const fetched = await fetchCode(address, opts);
    codeCall = fetched.call;
    if (!fetched.ok) {
      const why = `bytecode unavailable (${fetched.error})`;
      return {
        mintAuthority: unknown(`mintAuthority: ${why}`, { call: fetched.call }),
        minterRole: unknown(`minterRole: ${why}`, { call: fetched.call }),
      };
    }
    code = fetched.code;
  }
  codeCall = codeCall ?? `eth_getCode(${address}, ${block}) on ${net}`;

  if (!hasBytecode(code)) {
    // No code is not "no mint authority" — there is simply nothing to inspect at this block.
    const why = `no deployed bytecode at ${address} — nothing to scan`;
    return {
      mintAuthority: unknown(`mintAuthority: ${why}`, { call: codeCall }),
      minterRole: unknown(`minterRole: ${why}`, { call: codeCall }),
    };
  }

  const scanCall = `bytecode selector scan of ${codeCall}`;
  return {
    mintAuthority: heuristicField(code, SIGNATURES.mint, scanCall,
      'Detecting a mint selector does not identify WHO may call it; resolve the caller ' +
      'restriction (onlyOwner, MINTER_ROLE, a timelock) before judging supply risk. ' +
      'Equally, no match does not make a token fixed-supply: an upgradeable proxy can gain ' +
      'a mint function tomorrow, and this scan reads only today\'s bytecode.'),
    minterRole: heuristicField(code, SIGNATURES.minterRole, scanCall,
      'Role machinery is a capability, not a defect — every regulated stablecoin has it. ' +
      'What this CANNOT tell you is which addresses currently hold the role; enumerating ' +
      'holders needs getRoleMember() calls or a RoleGranted log sweep, neither of which is ' +
      'performed here.'),
  };
}

export default checkMintAuthority;
