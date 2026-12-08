import { describe, expect, it } from "vitest";
import { chainForPlatform, USDC } from "@despell-lab/cmc";
import { BUY_CHAINS } from "@/lib/cmc-buy/chains";
import { LOGO_DATA } from "@/lib/hsk-logos/logo-data";
import { cmcChainLogo, cmcUsdcLogo } from "./cmc-logos";

/*
  The /cmc page's network and USDC logos follow checked values only: a network
  by its chain id, USDC by its chain and address together.
*/

const other = "0x00000000000000000000000000000000000000aa";

describe("a network's logo on /cmc", () => {
  it("is the network's own, for every chain the ranking quotes", () => {
    const want: Record<number, string> = {
      1: "ethereum",
      56: "bsc",
      42161: "arbitrum",
      8453: "base",
      137: "polygon",
      10: "optimism",
      43114: "avalanche",
      57073: "ink",
      196: "xlayer",
      999: "hyperevm",
    };
    // The chains the ranking can quote are the ones it has a USDC for.
    expect(Object.keys(USDC).map(Number).sort()).toEqual(Object.keys(want).map(Number).sort());
    for (const [id, name] of Object.entries(want)) {
      expect(cmcChainLogo(Number(id)), id).toBe(name);
      expect(LOGO_DATA[cmcChainLogo(Number(id))!], id).toMatch(/^data:image\/svg\+xml;base64,/u);
    }
  });

  it("follows the chain id CMC's platform name maps to", () => {
    for (const [platform, name] of [["Base", "base"], ["BNB Smart Chain (BEP20)", "bsc"], ["X Layer", "xlayer"], ["HyperEVM", "hyperevm"], ["Ink", "ink"]] as const) {
      expect(cmcChainLogo(chainForPlatform(platform).chainId), platform).toBe(name);
    }
    for (const platform of ["Solana", "TON", "Robinhood Chain", "Some New Chain"]) expect(cmcChainLogo(chainForPlatform(platform).chainId), platform).toBeNull();
  });

  it("is none for a chain it does not know", () => {
    for (const id of [0, 2, 84532, 11155111, 177, 1337, 8454, NaN, -1, null, undefined]) expect(cmcChainLogo(id), String(id)).toBeNull();
  });
});

describe("USDC's logo on /cmc", () => {
  it("is drawn for the USDC a buy pays with on each chain, by chain and address", () => {
    for (const [id, usdc] of Object.entries(USDC)) {
      expect(cmcUsdcLogo(Number(id), usdc.address), id).toBe("usdc");
      expect(cmcUsdcLogo(Number(id), usdc.address.toUpperCase().replace("0X", "0x")), id).toBe("usdc");
    }
    for (const chain of Object.values(BUY_CHAINS)) expect(cmcUsdcLogo(chain.id, chain.usdc.address), chain.name).toBe("usdc");
  });

  it("is none for another address, the same address on another chain, a name or nothing", () => {
    const base = USDC[8453].address;
    for (const [id, address] of [[8453, other], [1, base], [56, base], [196, base], [8453, "USDC"], [8453, ""], [8453, null], [8453, undefined], [84532, base], [NaN, base]] as const) {
      expect(cmcUsdcLogo(id, address), `${id} ${address}`).toBeNull();
    }
  });
});
