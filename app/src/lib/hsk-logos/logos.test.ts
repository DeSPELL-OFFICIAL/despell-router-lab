import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SIMULATED_SETTLEMENT } from "@despell-lab/hsk";
import { chainName as proofName, isTestnet as proofTestnet } from "@/lib/hsk-proof/proof";
import { BASE_USDC, BASE_WETH, KNOWN_ROUTERS } from "@/lib/hsk-chat/checks";
import { chainLabel, chainLogo, isTestnet, routeLogo, SEPOLIA_USDC, tokenLogo, vendorLogo } from "./logos";
import { LOGO_DATA } from "./logo-data";

/*
  A logo follows a checked value: a token by its chain and address, a network by its chain id, a source by its exact
  id. A name alone ("USDC" in a tool's text) is never enough, so a fake token cannot borrow a real logo.
*/

const dir = join(import.meta.dirname, "files");
const other = "0x00000000000000000000000000000000000000aa";

describe("which logo a token gets", () => {
  it("is by its chain and address together", () => {
    expect(tokenLogo(8453, BASE_USDC)).toBe("usdc");
    expect(tokenLogo(8453, BASE_WETH)).toBe("weth");
    expect(tokenLogo(11155111, SEPOLIA_USDC)).toBe("usdc");
    expect(SEPOLIA_USDC.toLowerCase()).toBe(SIMULATED_SETTLEMENT.token.toLowerCase());
    expect(tokenLogo(8453, BASE_USDC.toLowerCase())).toBe("usdc");
  });

  it("is none for another address, the same address on another chain, or a name", () => {
    for (const [chainId, address] of [[8453, other], [1, BASE_USDC], [11155111, BASE_USDC], [8453, SEPOLIA_USDC], [8453, "USDC"], [8453, ""], [8453, undefined], [NaN, BASE_USDC], [177, BASE_USDC]] as const) {
      expect(tokenLogo(chainId, address), `${chainId} ${address}`).toBeNull();
    }
  });
});

describe("which logo a network or a source gets", () => {
  it("is by the chain id, and by the exact source id", () => {
    expect(chainLogo(8453)).toBe("base");
    expect(chainLogo(11155111)).toBe("ethereum");
    expect(chainLogo(177)).toBe("hashkey");
    for (const id of [0, 1, 10, 133, 8454, NaN, 84532]) expect(chainLogo(id), String(id)).toBeNull();
    expect(vendorLogo("LI.FI")).toBe("lifi");
    expect(vendorLogo("KyberSwap")).toBe("kyberswap");
    expect(vendorLogo("Uniswap v3")).toBe("uniswap");
    // OpenOcean: no mark that could be checked against its own, so it stays text.
    for (const v of ["OpenOcean", "lifi", "li.fi", "LI.FI ", "Uniswap", "constructor", "toString", "", undefined]) expect(vendorLogo(v as string), String(v)).toBeNull();
  });

  it("is, for a route, only a source whose known contract the route goes to", () => {
    for (const v of ["LI.FI", "KyberSwap", "Uniswap v3"]) {
      expect(routeLogo(v, KNOWN_ROUTERS[v][0]), v).toBe(vendorLogo(v));
      expect(routeLogo(v, KNOWN_ROUTERS[v][0].toLowerCase()), v).toBe(vendorLogo(v));
      for (const to of [other, undefined, "", KNOWN_ROUTERS.OpenOcean[0]]) expect(routeLogo(v, to), `${v} ${to}`).toBeNull();
    }
    expect(routeLogo("OpenOcean", KNOWN_ROUTERS.OpenOcean[0])).toBeNull();
    expect(routeLogo("toString", other)).toBeNull();
  });

  it("names a network as the proof page does, and no other", () => {
    for (const id of [8453, 11155111, 177]) expect(chainLabel(id), String(id)).toBe(proofName(id));
    for (const id of [0, 1, 10, 133, 84532, NaN]) expect(chainLabel(id), String(id)).toBeNull();
  });

  it("says which networks are test networks, as the proof page does", () => {
    for (const id of [11155111, 8453, 177, 1]) expect(isTestnet(id), String(id)).toBe(proofTestnet(id));
  });
});

describe("the files", () => {
  const names = Object.keys(LOGO_DATA) as (keyof typeof LOGO_DATA)[];

  it("are the very bytes the data holds, and nothing loads from anywhere", () => {
    const files = readdirSync(dir).filter((f) => /\.(svg|png)$/u.test(f));
    expect(files.map((f) => f.replace(/\.(svg|png)$/u, "")).sort()).toEqual([...names].sort());
    for (const f of files) {
      const name = f.replace(/\.(svg|png)$/u, "") as (typeof names)[number];
      const [head, b64] = LOGO_DATA[name].split(",");
      expect(head).toBe(f.endsWith(".png") ? "data:image/png;base64" : "data:image/svg+xml;base64");
      expect(Buffer.from(b64, "base64").equals(readFileSync(join(dir, f))), f).toBe(true);
    }
  });

  it("hold no script, event, remote address or foreign content", () => {
    const bad = /<script|\son[a-z]+\s*=|foreignObject|href\s*=|<image|<use|url\(\s*['"]?(?!#)|<style|@import|<!ENTITY|<!DOCTYPE|javascript:|<animate|<set\b|<a\b/iu;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".svg"))) expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(bad);
  });

  it("are the ones the README names, with their source and license", () => {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    for (const f of readdirSync(dir).filter((n) => /\.(svg|png)$/u.test(n))) {
      const row = readme.split("\n").find((l) => l.startsWith(`| \`${f}\``));
      expect(row, f).toBeDefined();
      expect(row).toContain(createHash("sha256").update(readFileSync(join(dir, f))).digest("hex"));
      expect(row).toMatch(/https:\/\/raw\.githubusercontent\.com\/[^ ]+\/[0-9a-f]{40}\//u);
      expect(row).toMatch(/MIT|Apache-2\.0/u);
    }
    expect(readme).toContain("no endorsement implied");
    expect(readme).toContain("Permission is hereby granted");
    expect(readme).toContain("Apache License");
  });
});
