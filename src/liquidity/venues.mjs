/**
 * The venue registry this module can actually read, per chain.
 *
 * It layers on top of ../util/chains.mjs rather than editing it: that file is the shared
 * chain table used across the library, and liquidity/ needs two things it does not carry —
 * concentrated-liquidity (V3) factories, and a `base` entry. Keeping the extension local
 * means the shared table stays a stable, minimal contract for everything else.
 *
 * WHAT THIS TABLE IS: a hand-verified list of venues and lockers we know how to query.
 * WHAT IT IS NOT: exhaustive, or self-updating. A token whose liquidity lives on a venue
 * absent from this list produces "no pair on the venues we checked", naming them — never
 * "no liquidity". Locker lists age fastest of all: lockers are deployed constantly and are
 * not discoverable on-chain by any general rule, so a miss is `unknown`, never "unlocked".
 */

import { CHAINS } from '../util/chains.mjs';

/** V3 pool fee tiers, in hundredths of a bip, as the factories index them. */
export const V3_FEE_TIERS = [100, 500, 2500, 3000, 10_000];

const EXTRA = {
  bsc: {
    v3Factories: [
      { name: 'PancakeSwapV3', address: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865' },
      { name: 'UniswapV3', address: '0xdb1d10011ad0ff90774d0c6bb92e5c5c8b4461f7' },
    ],
  },
  base: {
    id: 8453,
    factories: [
      { name: 'UniswapV2', address: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', feeBps: 30 },
    ],
    v3Factories: [
      { name: 'UniswapV3', address: '0x33128a8fc17869897dce68ed026d694621f6fdfd' },
      { name: 'PancakeSwapV3', address: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865' },
    ],
    quotes: [
      { name: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18 },
      { name: 'USDC', address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 },
      { name: 'DAI', address: '0x50c5725949a6f0c72e6c4a641f24049a917db0cb', decimals: 18 },
    ],
    // No locker addresses are registered for Base. That is deliberate rather than lazy:
    // listing addresses we have not verified would turn "we do not know" into a confident
    // wrong answer. With an empty list, lpLocked reports unknown() and names the gap.
    lockers: [],
  },
};

/**
 * Resolve a chain's venues.
 * @returns {object|null} null when the chain has no registry — the caller must report that
 *   as unknown(), not as "nothing found".
 */
export function venuesFor(chain) {
  if (typeof chain !== 'string') return null;
  const key = chain.toLowerCase();
  const base = CHAINS[key] ?? null;
  const extra = EXTRA[key] ?? null;
  if (!base && !extra) return null;
  const merged = { ...(base ?? {}), ...(extra ?? {}) };
  return {
    id: merged.id ?? null,
    factories: merged.factories ?? [],
    v3Factories: merged.v3Factories ?? [],
    quotes: merged.quotes ?? [],
    lockers: merged.lockers ?? [],
  };
}

export const KNOWN_CHAINS = [...new Set([...Object.keys(CHAINS), ...Object.keys(EXTRA)])];
