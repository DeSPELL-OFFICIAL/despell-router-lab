import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RowView, WrapperScreen } from "@despell-lab/cmc";
import { SignCard } from "@/components/sign-card/sign-card";
import { BUY_CHAINS } from "@/lib/cmc-buy/chains";
import { LOGO_DATA } from "@/lib/hsk-logos/logo-data";
import { buyCardMarks } from "./buy-card";
import { TokenMark } from "./token-mark";
import { WrapperList } from "./wrapper-list";

/*
  The token marks on /cmc: the token's logo in a circle with its network's on
  the corner, as DeSpell draws them. Without a logo the letters stay; an
  unknown network draws no corner.
*/

const NVDAC_LOGO = "https://s2.coinmarketcap.com/static/img/coins/64x64/42461.png";
const tokenSrc = (html: string) => [...html.matchAll(/<img[^>]*data-token-logo[^>]*>/gu)].map((m) => m[0].match(/src="([^"]*)"/u)?.[1]);
const chains = (html: string) => [...html.matchAll(/data-chain-logo="([a-z]+)"/gu)].map((m) => m[1]);
const letters = (html: string) => [...html.matchAll(/data-token-letters="true">([^<]*)</gu)].map((m) => m[1]);
const flow = (html: string, name: string) => html.match(new RegExp(`<div class="ds-flow" data-row="${name}">.*?</div>`, "u"))?.[0] ?? "";

describe("TokenMark", () => {
  it("draws the token's logo and its network's on the corner", () => {
    const html = renderToStaticMarkup(<TokenMark symbol="NVDAc" logo={NVDAC_LOGO} chainId={8453} />);
    expect(tokenSrc(html)).toEqual([NVDAC_LOGO]);
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(chains(html)).toEqual(["base"]);
    expect(html).toContain(`src="${LOGO_DATA.base}"`);
    expect(letters(html)).toEqual([]);
    expect(html).toContain('aria-hidden="true"');
  });

  it("keeps the token's letters without a logo, and draws no corner for a network it does not know", () => {
    for (const logo of [undefined, null, ""]) {
      const html = renderToStaticMarkup(<TokenMark symbol="NVDAX" logo={logo} chainId={196} />);
      expect(tokenSrc(html), String(logo)).toEqual([]);
      expect(letters(html)).toEqual(["NVD"]);
      expect(chains(html)).toEqual(["xlayer"]);
    }
    const html = renderToStaticMarkup(<TokenMark symbol="NVDA" logo={NVDAC_LOGO} chainId={1337} />);
    expect(tokenSrc(html)).toEqual([NVDAC_LOGO]);
    expect(chains(html)).toEqual([]);
    expect(chains(renderToStaticMarkup(<TokenMark symbol="NVDA" chainId={null} />))).toEqual([]);
  });
});

const row = (symbol: string, chainId: number, extra: Partial<RowView> = {}): RowView => ({
  key: `${chainId}:${symbol}`,
  symbol,
  issuer: "Issuer",
  chainName: "Base",
  chainId,
  address: "0x0000000000000000000000000000000000000001",
  cmcPriceUsd: 144.5,
  volume24hUsd: 58_200_000,
  receivedUsd: 99.67,
  premiumPct: 0.08,
  shortfallUsd: 0.33,
  knownCostUsd: 0.25,
  priceGapUsd: 0.08,
  badges: [],
  bestBlocked: null,
  buy: { kind: "enabled" },
  ...extra,
});

const screen = (rows: RowView[]): WrapperScreen => ({
  asset: { rwaId: 2, symbol: "NVDA", name: "Nvidia Corp" },
  spendUsd: 100,
  referencePriceUsd: 143.89,
  pricesAsOf: "2026-11-25T17:35:11.326Z",
  quotedAt: "2026-11-25T17:35:24.202Z",
  incomplete: 0,
  noBest: null,
  rows,
  folded: [],
});

describe("the wrapper list's rows", () => {
  it("draw each token's CMC logo with its network, and letters where CMC gave no logo", () => {
    const html = renderToStaticMarkup(
      <WrapperList
        screen={screen([row("NVDAc", 8453, { logo: NVDAC_LOGO }), row("NVDAB", 56), row("NVDAX", 57073, { logo: "https://s2.coinmarketcap.com/static/img/coins/64x64/38093.png" })])}
        connectorHost="app.despell.io"
        production
      />,
    );
    expect(tokenSrc(html)).toEqual([NVDAC_LOGO, "https://s2.coinmarketcap.com/static/img/coins/64x64/38093.png"]);
    expect(letters(html)).toEqual(["NVD"]);
    expect(chains(html)).toEqual(["base", "bsc", "ink"]);
  });
});

describe("the buy card's amounts", () => {
  const chain = BUY_CHAINS[8453];
  const view = {
    sends: { amount: "−1", token: "USDC", chain: "Base" },
    receives: { amount: "+0.00658071", token: "NVDAc", note: "min 0.00654781 · ≈ $1.00 CMC" },
  };
  const outcome = {
    received: { amount: "+0.00658059", token: "NVDAc", chain: "Base", note: "block 65373964" },
    tx: { hash: `0x${"ab".repeat(32)}`, href: "https://basescan.org/tx/0x" },
  };

  it("show USDC's logo on what is sent and the token's on what arrives, each with the network", () => {
    const m = buyCardMarks(chain, "NVDAc", NVDAC_LOGO, view, outcome);
    const html = renderToStaticMarkup(<SignCard title="USDC → NVDAc" sends={m.sends} receives={m.receives} outcome={m.outcome} />);
    const sends = flow(html, "sends");
    expect(sends).toContain(`src="${LOGO_DATA.usdc}"`);
    expect(chains(sends)).toEqual(["base"]);
    expect(tokenSrc(flow(html, "receives"))).toEqual([NVDAC_LOGO]);
    expect(chains(flow(html, "receives"))).toEqual(["base"]);
    expect(tokenSrc(flow(html, "received"))).toEqual([NVDAC_LOGO]);
    expect(chains(flow(html, "received"))).toEqual(["base"]);
    // The names stay written beside the marks.
    expect(sends).toContain("−1 USDC");
    expect(flow(html, "received")).toContain("+0.00658059 NVDAc");
  });

  it("keep letters without a logo, and the empty mark where no token is known", () => {
    const m = buyCardMarks(BUY_CHAINS[56], "NVDAB", undefined, { sends: view.sends, receives: { amount: "—", token: "" } }, {
      ...outcome,
      received: { amount: "see transaction", token: "", chain: "BNB Smart Chain" },
    });
    const html = renderToStaticMarkup(<SignCard title="USDC → NVDAB" sends={m.sends} receives={m.receives} outcome={m.outcome} />);
    expect(chains(flow(html, "sends"))).toEqual(["bsc"]);
    expect(flow(html, "receives")).not.toContain("cmc-mark");
    expect(flow(html, "received")).not.toContain("cmc-mark");
    const filled = renderToStaticMarkup(<SignCard title="t" receives={buyCardMarks(BUY_CHAINS[56], "NVDAB", undefined, view, undefined).receives} />);
    expect(letters(flow(filled, "receives"))).toEqual(["NVD"]);
    expect(chains(flow(filled, "receives"))).toEqual(["bsc"]);
  });
});
