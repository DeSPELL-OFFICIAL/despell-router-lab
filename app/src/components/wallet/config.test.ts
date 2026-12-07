import { describe, expect, it } from "vitest";
import { LAB_CHAINS, makeWagmiConfig, WALLET_CHAINS } from "./config";

describe("wallet chains", () => {
  it("keeps X Layer out of the chains /hsk's cards may send on", () => {
    // Base Sepolia, Giwa Sepolia, Base, HashKey Chain, Ethereum Sepolia: the list /hsk had before /xlayer
    expect(LAB_CHAINS.map((c) => c.id)).toEqual([84532, 91342, 8453, 177, 11155111]);
  });

  it("lets the wallet connection reach X Layer for /xlayer's card", () => {
    expect(WALLET_CHAINS.map((c) => c.id)).toEqual([...LAB_CHAINS.map((c) => c.id), 196]);
    expect(makeWagmiConfig().chains.map((c) => c.id)).toEqual(WALLET_CHAINS.map((c) => c.id));
  });
});
