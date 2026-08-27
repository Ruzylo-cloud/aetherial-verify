/**
 * Proxy and upgradeability — is the code you audited the code that will run tomorrow?
 *
 * We read storage slots rather than scan bytecode because the slots are the standard: any
 * EIP-1967 proxy, whatever compiler or framework produced it, keeps the implementation
 * address at the same well-known word. Scanning a proxy's bytecode, by contrast, tells you
 * almost nothing — a minimal proxy is ~45 bytes of delegatecall and holds no selectors.
 *
 * The transparent/UUPS distinction is inferred, and inference is labelled as such:
 *   - an EIP-1967 ADMIN slot that is set is the transparent-proxy signature (the admin lives
 *     in the proxy),
 *   - an EIP-1822 PROXIABLE slot answered BY THE IMPLEMENTATION is the UUPS signature (the
 *     upgrade function lives in the implementation, so there is no proxy-side admin).
 * Neither is proof. A bespoke proxy can set both, or neither, and still be upgradeable.
 */

import { sourced, unknown } from '../sources/index.mjs';
import { isAddress } from '../adapters/evm.mjs';
import {
  EIP1967_IMPLEMENTATION_SLOT, EIP1967_ADMIN_SLOT, EIP1967_BEACON_SLOT, EIP1822_PROXIABLE_SLOT,
  ZEPPELINOS_IMPLEMENTATION_SLOT, ZEPPELINOS_ADMIN_SLOT,
  slotIsEmpty, addressFromWord,
} from './scan.mjs';

/**
 * CHECKS: EIP-1967 implementation/admin/beacon slots and the EIP-1822 PROXIABLE slot, and
 * reports the implementation address when one is set.
 * CANNOT determine: diamond (EIP-2535) proxies, bespoke upgrade mechanisms with no standard
 * slot, or whether the upgrade key is a multisig, a timelock or one hot wallet.
 *
 * @param {string} address
 * @param {{adapter:object, chain?:string, block?:string}} opts
 * @returns {Promise<{upgradeable:object}>}
 * @throws {Error} for a malformed address or missing adapter.
 */
export async function checkProxy(address, { adapter, chain, block = 'latest' } = {}) {
  if (!isAddress(address)) throw new Error(`checkProxy: "${address}" is not a 20-byte hex address`);
  if (!adapter) throw new Error('checkProxy requires an adapter');
  const net = chain ?? adapter.chain ?? 'evm';
  const call = `eth_getStorageAt(${address}, EIP-1967/EIP-1822 slots) on ${net}`;

  const [impl, admin, beacon, proxiable, ozImpl, ozAdmin] = await Promise.all([
    adapter.getStorageAt(address, EIP1967_IMPLEMENTATION_SLOT, block),
    adapter.getStorageAt(address, EIP1967_ADMIN_SLOT, block),
    adapter.getStorageAt(address, EIP1967_BEACON_SLOT, block),
    adapter.getStorageAt(address, EIP1822_PROXIABLE_SLOT, block),
    adapter.getStorageAt(address, ZEPPELINOS_IMPLEMENTATION_SLOT, block),
    adapter.getStorageAt(address, ZEPPELINOS_ADMIN_SLOT, block),
  ]);

  // The implementation slot is the load-bearing read. Without it we know nothing about
  // upgradeability at all, and say so rather than reporting `detected: false`.
  if (!impl.ok) return { upgradeable: unknown(`upgradeable: ${impl.error}`, { call }) };

  const standards = [];
  let implementation = null;
  if (!slotIsEmpty(impl.result)) {
    standards.push('eip1967.implementation');
    implementation = addressFromWord(impl.result);
  }
  if (beacon.ok && !slotIsEmpty(beacon.result)) standards.push('eip1967.beacon');
  if (proxiable.ok && !slotIsEmpty(proxiable.result)) {
    standards.push('eip1822.proxiable');
    if (!implementation) implementation = addressFromWord(proxiable.result);
  }
  if (ozImpl.ok && !slotIsEmpty(ozImpl.result)) {
    standards.push('zeppelinos.implementation');
    if (!implementation) implementation = addressFromWord(ozImpl.result);
  }
  let adminAddress = admin.ok && !slotIsEmpty(admin.result) ? addressFromWord(admin.result) : null;
  if (adminAddress) standards.push('eip1967.admin');
  if (!adminAddress && ozAdmin.ok && !slotIsEmpty(ozAdmin.result)) {
    adminAddress = addressFromWord(ozAdmin.result);
    standards.push('zeppelinos.admin');
  }

  // Pattern inference. `null` — not "unknown proxy", not "none" — when nothing was detected,
  // because there is no pattern to name when there is no proxy.
  let pattern = null;
  if (standards.length) {
    if (standards.includes('eip1967.beacon')) pattern = 'beacon';
    else if (standards.includes('zeppelinos.implementation')) pattern = 'zeppelinos (pre-EIP-1967 OpenZeppelin proxy)';
    else if (adminAddress) pattern = 'transparent (admin slot set)';
    else if (standards.includes('eip1822.proxiable')) pattern = 'uups (PROXIABLE set, no admin slot)';
    else pattern = 'eip1967 (implementation set, admin slot empty — likely UUPS)';
  }

  const unreadable = [
    !admin.ok && 'admin', !beacon.ok && 'beacon', !proxiable.ok && 'eip1822',
    !ozImpl.ok && 'zeppelinos.implementation', !ozAdmin.ok && 'zeppelinos.admin',
  ].filter(Boolean);

  return {
    upgradeable: sourced(
      { detected: standards.length > 0, standards, pattern, implementation, admin: adminAddress },
      {
        call,
        note:
          `Standard proxy slots only (EIP-1967 implementation/admin/beacon, EIP-1822 PROXIABLE, and `+
          `the pre-1967 zeppelinos slots USDC still uses). ` +
          `false here means NO STANDARD SLOT IS SET — it does not rule out a non-standard or ` +
          `diamond (EIP-2535) proxy, nor a contract with a bespoke upgrade mechanism. When ` +
          `detected, every bytecode-derived field in the report describes the PROXY's code, not ` +
          `the implementation's: re-run checkContract against \`implementation\` for the real logic. ` +
          `\`pattern\` is INFERRED from which slots are populated and is not authoritative.` +
          (unreadable.length ? ` Slots not readable this run: ${unreadable.join(', ')}.` : ''),
      }
    ),
  };
}

export default checkProxy;
