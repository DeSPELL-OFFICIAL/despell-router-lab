import { describe, expect, it } from "vitest";
import { CMC_BUY_CHAINS, LAB_CHAINS, makeWagmiConfig, WALLET_CHAINS } from "./config";

describe("wallet chains", () => {
  it("keeps X Layer out of the chains /hsk's cards may send on", () => {
    // Base Sepolia, Giwa Sepolia, Base, HashKey Chain, Ethereum Sepolia: the list /hsk had before /xlayer
    expect(LAB_CHAINS.map((c) => c.id)).toEqual([84532, 91342, 8453, 177, 11155111]);
  });

  it("lets the wallet connection reach X Layer for /xlayer's card", () => {
    expect(WALLET_CHAINS.map((c) => c.id)).toEqual([...LAB_CHAINS.map((c) => c.id), 196, ...CMC_BUY_CHAINS.map((c) => c.id)]);
    expect(makeWagmiConfig().chains.map((c) => c.id)).toEqual(WALLET_CHAINS.map((c) => c.id));
  });

  it("lets the wallet connection reach the other chains /cmc's buy card signs on, outside /hsk's list", () => {
    // Ethereum, BNB Smart Chain, Arbitrum; Base is in LAB_CHAINS and X Layer is added for /xlayer
    expect(CMC_BUY_CHAINS.map((c) => c.id)).toEqual([1, 56, 42161]);
    const wallet = WALLET_CHAINS.map((c) => c.id) as number[];
    for (const id of [1, 56, 42161, 8453, 196]) expect(wallet, String(id)).toContain(id);
    for (const id of [1, 56, 42161, 196]) expect(LAB_CHAINS.map((c) => c.id) as number[], String(id)).not.toContain(id);
  });
});
