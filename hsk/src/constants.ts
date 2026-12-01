/*
  Fixed values of the demo market. One pair on one chain: Base USDC -> WETH.
  Changing a value here changes what the seller may promise and what the buyer
  accepts, so every reader of a commitment checks it against these.
*/

import type { Address } from "viem";

export const BASE_CHAIN_ID = 8453;
export const BASE_NAME = "Base";
export const DEFAULT_BASE_RPC_URL = "https://mainnet.base.org";

export type TokenInfo = { readonly symbol: string; readonly address: Address; readonly decimals: number };

export const BASE_USDC: TokenInfo = { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 };
export const BASE_WETH: TokenInfo = { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18 };

/** Sell amount bounds, USDC base units: 1 to 100 USDC. */
export const MIN_SELL_RAW = 1_000_000n;
export const MAX_SELL_RAW = 100_000_000n;

/**
  The address every same-block simulation runs from. It is a public Base address
  that holds plenty of USDC; nobody here holds its key and nothing is ever sent
  from it. Simulating from it lets the comparison run whether or not the person's
  own wallet holds USDC (no state override needed). Vendor calldata for the
  comparison is built with this address as sender and recipient, so it is never
  reused for a real swap: the swap card fetches the route again for the person's
  own address.
*/
export const SIM_TAKER: Address = "0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A";

/** The route fee the buyer pays the seller through HSP, in the settlement token (6 decimals): 0.10. */
export const ROUTE_FEE_RAW = 100_000n;
export const ROUTE_FEE_USD = "0.10";
export const ROUTE_FEE_DECIMALS = 6;
/**
  HSP turns the order's USD price into token units itself, so the amount it asks the payer for can differ from the fee:
  by this many bps of it at most, either way (99000 to 101000 units for 0.10 in a 6-decimal token).
*/
export const FEE_SLACK_BPS = 100;

/** The tolerance every demo seller promises (sellers.ts uses it). */
export const HONEST_TOLERANCE_BPS = 10;
/** The widest tolerance a promise may carry: what the sellers use. A wider one would let a bad sale pass as within it. */
export const PROMISE_TOLERANCE_MAX_BPS = HONEST_TOLERANCE_BPS;
/** How many blocks old (Base: 2 seconds each, so 30 minutes) a promise's block may be when its fee is paid. */
export const MAX_BLOCK_AGE = 900;

/** Partial verdict: sellerShareBps = 10000 + diffBps * k, clamped to 1..9999. */
export const PARTIAL_SHARE_K = 200;

/**
  The buyer counts a shortfall of 1 or 2 bps as best. The sellers and the buyer
  each ask the vendors on their own, and two answers of one vendor can differ by a
  bit; that alone should not turn an honest sale into a partial one.
*/
export const NOISE_BAND_BPS = 2;

/**
  The buyer's own quotes are taken with the offers, not after paying, so waiting gains nothing. But a vendor's quote is
  built on its own view of the chain, some seconds before or after block N, and the best of several is taken: at block N
  it can beat a route that was the best when it was asked for. Such a quote counts against the seller only by what it
  gains beyond this allowance. The seller's own measured routes are re-run exactly and count in full.
*/
export const FRESH_QUOTE_BAND_BPS = 10;

/**
  Promise lifetime. Long enough for a sale that ends in a refund and the next one after it (four signatures). The
  relay signs a promise only while at least 60 seconds of it remain; an HSP quote lasts 5 minutes.
*/
export const DEFAULT_TTL_SECONDS = 1200;
export const MIN_TTL_SECONDS = 300;
export const MAX_TTL_SECONDS = 3600;

export function ttlSeconds(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= MIN_TTL_SECONDS && value <= MAX_TTL_SECONDS ? value : DEFAULT_TTL_SECONDS;
}

/** HashKey Chain mainnet, where the verdict and its TCA record are written. */
export const HSK_CHAIN_ID = 177;
export const HSK_CHAIN_NAME = "HashKey Chain";
export const DEFAULT_HSK_RPC_URL = "https://mainnet.hsk.xyz";

/** Explorer links by chain id. */
export const EXPLORERS: Readonly<Record<number, string>> = {
  8453: "https://basescan.org",
  177: "https://hsk.blockscout.com",
  11155111: "https://sepolia.etherscan.io",
};

export const CHAIN_NAMES: Readonly<Record<number, string>> = {
  8453: "Base",
  177: "HashKey Chain",
  133: "HashKey Chain Testnet",
  11155111: "Ethereum Sepolia",
};

export function chainName(id: number): string {
  return CHAIN_NAMES[id] ?? `Chain ${id}`;
}
