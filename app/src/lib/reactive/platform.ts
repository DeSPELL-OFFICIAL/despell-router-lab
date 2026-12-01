import { encodeAbiParameters, getAddress, keccak256, parseAbiParameters, type Address, type Hex } from "viem";

/*
  Where the product's contracts are, and the limits they keep. All public
  values. Everything the page reads, quotes, signs or lists goes through one
  Platform, so the tests and a local fork can hand in their own.
*/

export const BASE_SEPOLIA_ID = 84532;
export const LASNA_ID = 5318007;

export const CHAIN_NAME = "Base Sepolia";
export const EXPLORER = "https://sepolia.basescan.org";
export const REACTSCAN = "https://lasna.reactscan.net";
export const LASNA_RPC = "https://lasna-rpc.rnk.dev/";

export const ETH: Address = "0x0000000000000000000000000000000000000000";
export const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
/** Uniswap v4's flag for a fee the hook sets (LPFeeLibrary.DYNAMIC_FEE_FLAG). */
export const DYNAMIC_FEE = 0x800000;

/** https://docs.uniswap.org/contracts/v4/deployments (Base Sepolia) */
export const UNISWAP = {
  poolManager: getAddress("0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408"),
  stateView: getAddress("0x571291b572ed32ce6751a2Cb2486EbEe8DEfB9B4"),
  quoter: getAddress("0x5e6B8B8AFA7e5CEF6C09dd2A67aBA9FB12C75623"),
  positionManager: getAddress("0x4B2C77d209D3405F41a037Ec6c77F7F5b8e2ca80"),
} as const;

/** Multicall3, the same address on every chain. */
export const MULTICALL3 = getAddress("0xcA11bde05977b3631167028862bE2a173976CA11");

export type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };

const POOL_KEY = parseAbiParameters("address, address, uint24, int24, address");

/** PoolId is the keccak256 of the ABI-encoded key (v4-core PoolIdLibrary). */
export function poolIdOf(key: PoolKey): Hex {
  return keccak256(encodeAbiParameters(POOL_KEY, [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
}

export const txUrl = (hash: Hex) => `${EXPLORER}/tx/${hash}`;
export const addressUrl = (address: Address) => `${EXPLORER}/address/${address}`;
export const lasnaTxUrl = (hash: Hex) => `${REACTSCAN}/tx/${hash}`;
/** Reactscan finds the reaction to a Base Sepolia transaction by its hash (dev.reactive.network/reactscan). */
export const reactscanSearchUrl = (originTx: Hex) => `${REACTSCAN}/search?q=${originTx}`;
export const lasnaAddressUrl = (address: Address) => `${REACTSCAN}/address/${address}`;

/** The product's own contracts on Base Sepolia, and the reaction on Lasna (reactive/src/platform). */
export type Platform = {
  hook: Address;
  guard: Address;
  guardedSwap: Address;
  tester: Address;
  tank: Address;
  /** PoolReflex on Reactive Lasna. */
  reflex: Address;
  /** Block the hook was deployed at (Base Sepolia) and the block PoolReflex was (Lasna): where the history starts. */
  fromBlock: bigint;
  lasnaFromBlock: bigint;
};
