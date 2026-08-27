/**
 * Ownership — three different facts that scanners routinely collapse into one boolean.
 *
 *   1. There is no owner() function.        -> we do not know who controls this contract.
 *   2. owner() returns the zero address.    -> ownership was renounced (of THAT role).
 *   3. owner() returns a live address.      -> someone controls it; who, we then ask.
 *
 * Case 1 is the dangerous collapse: a token using AccessControl roles has no owner(), and a
 * scanner that prints "ownership renounced: true" for it has invented a safety property. Here
 * case 1 is `unknown` and says why, forever.
 *
 * When an owner IS found we take one more step and read the owner's own bytecode, because
 * "owned by an EOA" and "owned by a multisig or timelock" are wildly different risk claims
 * and the difference is one eth_getCode away. We report the distinction we can prove — code
 * or no code — and refuse to guess at "multisig", which we cannot establish from code length.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isAddress, ZERO_ADDRESS } from '../adapters/evm.mjs';
import { selector } from '../util/keccak.mjs';
import { addressFromWord, isEmptyReturn, hasBytecode } from './scan.mjs';

/** Accessors in order of preference. getOwner() is the BEP-20 spelling, common on BSC. */
const OWNER_ACCESSORS = ['owner()', 'getOwner()'];

/**
 * CHECKS: owner()/getOwner(), whether the result is the zero address, and whether the owner
 * address holds code.
 * CANNOT determine: whether other privileged roles remain (AccessControl, a separate minter,
 * a proxy admin), nor whether an owning contract is a real multisig or a rug wrapper.
 *
 * @param {string} address
 * @param {{adapter:object, chain?:string, block?:string}} opts
 * @returns {Promise<{owner:object, ownershipRenounced:object, ownerIsContract:object}>}
 * @throws {Error} for a malformed address or missing adapter.
 */
export async function checkOwnership(address, { adapter, chain, block = 'latest' } = {}) {
  if (!isAddress(address)) throw new Error(`checkOwnership: "${address}" is not a 20-byte hex address`);
  if (!adapter) throw new Error('checkOwnership requires an adapter');
  const net = chain ?? adapter.chain ?? 'evm';

  const attempts = [];
  let ownerAddr = null;
  let ownerCall = null;

  for (const sig of OWNER_ACCESSORS) {
    const call = `eth_call ${sig} [${selector(sig)}] on ${address} @ ${net}`;
    const res = await adapter.ethCall(address, selector(sig), block);
    if (!res.ok) { attempts.push(`${sig} not callable (${res.error})`); continue; }
    if (isEmptyReturn(res.result)) {
      // Empty returndata is a fallback answering, not a zero address. Treating "0x" as
      // address(0) is precisely how a scanner reports a rug as renounced.
      attempts.push(`${sig} returned empty data (${res.result}) — no such function`);
      continue;
    }
    ownerAddr = addressFromWord(res.result);
    ownerCall = call;
    break;
  }

  if (!ownerAddr) {
    const why =
      `no owner accessor answered (${attempts.join('; ')}). The contract may use a different ` +
      `access-control scheme (e.g. OpenZeppelin AccessControl roles), which this check cannot ` +
      `read. Absence of owner() is NOT evidence that ownership was renounced.`;
    const call = `eth_call ${OWNER_ACCESSORS.join(' / ')} on ${address} @ ${net}`;
    return {
      owner: unknown(`owner: ${why}`, { call }),
      ownershipRenounced: unknown(`ownershipRenounced: ${why}`, { call }),
      ownerIsContract: unknown(`ownerIsContract: ${why}`, { call }),
    };
  }

  const renounced = ownerAddr === ZERO_ADDRESS;
  const out = {
    owner: sourced(ownerAddr, {
      call: ownerCall,
      note: renounced
        ? `The owner slot holds the zero address. Renounced ownership is NOT the same as "no ` +
          `admin" — other privileged roles, a separate minter, or a proxy admin can survive it.`
        : `A non-zero owner is not itself a defect; it may be a multisig or a timelock. See ` +
          `\`ownerIsContract\` for the only part of that this library can prove.`,
    }),
    ownershipRenounced: sourced(renounced, {
      call: ownerCall,
      note: `true means the owner slot is exactly ${ZERO_ADDRESS}. Burn-address owners ` +
        `(0x…dead) are NOT counted as renounced here, because they are a different fact and ` +
        `would show up in \`owner\`.`,
    }),
  };

  if (renounced) {
    // Asking whether the zero address holds code is meaningless, and answering "false" would
    // read as a finding about a real owner. It has no answer, so it gets none.
    out.ownerIsContract = unknown(
      'ownerIsContract: owner is the zero address, so there is no owner account to classify.',
      { call: ownerCall }
    );
    return out;
  }

  const codeCall = `eth_getCode(${ownerAddr}, ${block}) on ${net} (the owner account)`;
  const codeRes = await adapter.getCode(ownerAddr, block);
  if (!codeRes.ok) {
    out.ownerIsContract = unknown(`ownerIsContract: ${codeRes.error}`, { call: codeCall });
  } else {
    const isContract = hasBytecode(String(codeRes.result || '0x'));
    out.ownerIsContract = sourced(isContract, {
      call: codeCall,
      note: isContract
        ? `The owner holds code, so it is a contract — possibly a multisig or timelock, ` +
          `possibly a single-key wrapper. This check CANNOT tell those apart; read the ` +
          `owner's own source before treating it as decentralised control.`
        : `The owner has no code at this block, so it is an externally owned account: one ` +
          `private key. That is a stronger statement of risk than "has an owner", and it is ` +
          `the reason this field is separate from \`ownershipRenounced\`.`,
    });
  }

  return out;
}

export default checkOwnership;
