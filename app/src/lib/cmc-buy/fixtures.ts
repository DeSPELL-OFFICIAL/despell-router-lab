import type { BuyQuote } from "@despell-lab/cmc";
import type { Address } from "viem";

/*
  Shared test values for lib/cmc-buy: the buy the recorded LI.FI quote
  describes (1 USDC -> NVDAc on Base, cmc/test/fixtures), as parseBuyQuote
  returns it. Test-only.
*/

export const BUYER = "0x552008c0f6870c2f77e5cC1d2eb9bdff03e30Ea0" as Address;
export const NVDAC = "0xb20000000000000000000078ee7ce2fE4908108C" as Address;
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
export const DIAMOND = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE" as Address;
export const SWAP_DATA = `0x5fd9ae2e${"00".repeat(64)}` as const;

export const QUOTE: BuyQuote = {
  chainId: 8453,
  account: BUYER,
  pay: { address: BASE_USDC.toLowerCase(), symbol: "USDC", decimals: 6, amount: "1000000" },
  receive: { address: NVDAC, symbol: "NVDAc", decimals: 8, amount: "659474", minAmount: "656177" },
  spender: DIAMOND,
  tx: { to: DIAMOND, data: SWAP_DATA, value: "0" },
  tool: "nordstern",
  toolName: "Nordstern Finance",
  gasUsd: 0.0048,
  feeUsd: 0.0025,
  extraFeeUsd: 0,
  id: "de2ab082-28e1-4b14-81e9-4f1e9d4dbf28:0",
};
