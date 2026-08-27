/**
 * Per-chain constants: V2-style factories, quote assets, and known LP-locker contracts.
 *
 * What this is: a hand-maintained registry of the venues we know how to check.
 * What it is NOT: exhaustive. A token whose only liquidity sits on a venue absent from this
 * table will report `pairs` as an empty set — which the liquidity module reports as
 * "no pair found on the factories we checked", naming them, rather than "no liquidity".
 * The distinction matters and is preserved in every result.
 *
 * Locker lists are the weakest data here — lockers are deployed constantly and are not
 * discoverable on-chain by any general rule. Treat a miss as unknown, never as "unlocked".
 */

/** @typedef {{ name: string, address: string }} NamedAddress */

export const CHAINS = {
  ethereum: {
    id: 1,
    factories: [
      { name: 'UniswapV2', address: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f', feeBps: 30 },
      { name: 'SushiSwap', address: '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac', feeBps: 30 },
    ],
    quotes: [
      { name: 'WETH', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 },
      { name: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
      { name: 'USDT', address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
      { name: 'DAI', address: '0x6b175474e89094c44da98b954eedeac495271d0f', decimals: 18 },
    ],
    lockers: [
      { name: 'Unicrypt (UNCX) V2', address: '0x663a5c229c09b049e36dcc11a9b0d4a8eb9db214' },
      { name: 'Team Finance', address: '0xe2fe530c047f2d85298b07d9333c05737f1435fb' },
    ],
  },
  bsc: {
    id: 56,
    factories: [
      { name: 'PancakeSwapV2', address: '0xca143ce32fe78f1f7019d7d551a6402fc5350c73', feeBps: 25 },
    ],
    quotes: [
      { name: 'WBNB', address: '0xbb4cdb9cb20447cb4b1cd3d3c1ee4d5a53f11f2e', decimals: 18 },
      { name: 'BUSD', address: '0xe9e7cea3dedca5984780bafc599bd69add087d56', decimals: 18 },
      { name: 'USDT', address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
    ],
    lockers: [
      { name: 'PinkLock V2', address: '0x407993575c91ce7643a4d4ccacc9a98c36ee1bbe' },
      { name: 'Unicrypt (UNCX) BSC', address: '0xc765bddb93b0d1c1a88282ba0fa6b2d00e3e0c83' },
    ],
  },
  arbitrum: {
    id: 42161,
    factories: [
      { name: 'UniswapV2', address: '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9', feeBps: 30 },
      { name: 'SushiSwap', address: '0xc35dadb65012ec5796536bd9864ed8773abc74c4', feeBps: 30 },
      { name: 'CamelotV2', address: '0x6eccab422d763ac031210895c81787e87b43a652', feeBps: 30 },
    ],
    quotes: [
      { name: 'WETH', address: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', decimals: 18 },
      { name: 'USDC', address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 },
      { name: 'USDC.e', address: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', decimals: 6 },
      { name: 'USDT', address: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', decimals: 6 },
    ],
    // No locker set is registered for Arbitrum here. That is deliberate: rather than list
    // addresses we have not verified, `lpLocked` returns unknown() naming the gap.
    lockers: [],
  },
};

/** Look up a chain by key. Returns null for chains this library has no registry for. */
export function chainConfig(chain) {
  if (typeof chain !== 'string') return null;
  return CHAINS[chain.toLowerCase()] ?? null;
}

export const SUPPORTED_CHAINS = Object.keys(CHAINS);
