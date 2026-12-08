import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RowView, WrapperScreen } from "@despell-lab/cmc";
import { WrapperList } from "./wrapper-list";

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

const screen = (rows: RowView[], extra: Partial<WrapperScreen> = {}): WrapperScreen => ({
  asset: { rwaId: 2, symbol: "NVDA", name: "Nvidia Corp" },
  spendUsd: 100,
  referencePriceUsd: 143.89,
  pricesAsOf: "2026-11-25T17:35:11.326Z",
  quotedAt: "2026-11-25T17:35:24.202Z",
  incomplete: 0,
  noBest: null,
  rows,
  folded: [{ key: "x", symbol: "NVDAX", issuer: "Backed Assets", chainName: "Solana", reason: "non_evm_chain" }],
  ...extra,
});

const render = (s: WrapperScreen, production = true, backingOffUntil: string | null = null) =>
  renderToStaticMarkup(
    <WrapperList
      screen={s}
      connectorHost={production ? "app.despell.io" : "test.despell.io"}
      production={production}
      backingOffUntil={backingOffUntil}
    />,
  );

describe("WrapperList", () => {
  it("keeps 'receives the most' on the true best and turns off only its DeSpell link when DeSpell cannot buy it", () => {
    const html = render(
      screen([
        row("rNVDA", 42161, { badges: ["best"], buy: { kind: "disabled", reason: "not_on_despell" } }),
        row("NVDAc", 8453, { badges: ["best_buyable"] }),
      ]),
    );
    expect(html).toMatch(/data-badge="best".*Receives the most/);
    expect(html).toMatch(/data-badge="best-buyable".*Most you can buy on DeSpell/);
    expect(html).toContain("Not on DeSpell&#x27;s verified token list");
    // [Buy] opens the buy card on this page for both; only the DeSpell link depends on DeSpell.
    expect(html).toMatch(/<button type="button" class="ds-btn is-secondary">Buy rNVDA<\/button>/);
    expect(html).toMatch(/<button type="button" class="ds-btn is-primary">Buy NVDAc<\/button>/);
    expect(html.match(/>Open in DeSpell</g)).toHaveLength(1);
  });

  it("shows the no-winner state without badges", () => {
    const html = render(screen([row("NVDAX", 196)], { noBest: "incomplete", incomplete: 3 }));
    expect(html).toContain('data-state="no-best"');
    expect(html).toContain("No winner this time.");
    expect(html).toContain("Measure again");
    expect(html).not.toContain("data-badge=");
  });

  it("while backing off, says when the next measurement is instead of offering to measure again", () => {
    const html = render(screen([row("NVDAX", 196)], { noBest: "incomplete", incomplete: 3 }), true, "2026-11-25T19:50:00.000Z");
    expect(html).toMatch(/Next measurement after (<!-- -->)?19:50:00 UTC/);
    expect(html).not.toContain("Measure again");
  });

  it("names the price source, times, and where Buy and the DeSpell link go", () => {
    const html = render(screen([row("NVDAX", 196, { badges: ["best"] })]));
    expect(html).toContain("Prices CoinMarketCap RWA");
    expect(html).toContain("CMC average tokenized price");
    expect(html).toContain("17:35:11 UTC");
    expect(html).toContain("17:35:24 UTC");
    expect(html.replace(/<!-- -->/g, "")).toContain(
      "Buy opens a card on this page, quoted for your wallet and simulated before you sign. Open in DeSpell, the other way, goes to app.despell.io (production: signing there buys the real token).",
    );
    expect(render(screen([row("NVDAX", 196)]), false)).toContain("test.despell.io (not production: a test deployment)");
  });

  it("folds wrappers without a route, with the reason", () => {
    const html = render(screen([row("NVDAX", 196)]));
    expect(html).toMatch(/1 more wrapper without a route/);
    expect(html).toContain("not an EVM chain");
  });
});

describe("WrapperList rows", () => {
  it("opens the best row and keeps a blocked row above it folded", () => {
    const html = render(
      screen([
        row("Cheap", 1, { bestBlocked: "discount_over_1pct" }),
        row("Best", 8453, { badges: ["best"] }),
        row("Other", 56),
      ]),
    );
    const open = [...html.matchAll(/<details class="cmc-row"( open="")? data-row="([^"]+)"/g)].map((m) => [m[2], Boolean(m[1])]);
    expect(open).toEqual([
      ["1:Cheap", false],
      ["8453:Best", true],
      ["56:Other", false],
    ]);
  });
});

describe("WrapperList for the picked stock", () => {
  it("measures the same stock again, not the default one", () => {
    const s = screen([row("TSLAx", 1)], { asset: { rwaId: 14, symbol: "TSLA", name: "Tesla, Inc." }, noBest: "incomplete", incomplete: 1, folded: [] });
    const html = render(s);
    expect(html).toContain('href="/cmc?symbol=TSLA"');
    expect(html).toContain("Tesla, Inc. tokenized stock");
    expect(html).not.toMatch(/NVDA|Nvidia/i);
  });

  it("says the ranking quotes use a placeholder address and a buy is quoted for the visitor", () => {
    const html = render(screen([row("NVDAX", 196)]));
    expect(html).toMatch(/data-placeholder[^>]*>The ranking quotes are asked for a placeholder sender address \(0x…dEaD\), only to compare routes\. A buy is quoted again for your own wallet\./);
  });

  it("shows what the measurement cost when given", () => {
    const html = renderToStaticMarkup(
      <WrapperList
        screen={screen([row("NVDAX", 196)])}
        connectorHost="app.despell.io"
        production
        cost={{ cmcCalls: 2, cmcCredits: 2, lifiQuotes: 13 }}
      />,
    );
    expect(html.replace(/<!-- -->/g, "")).toContain("This measurement: 2 CoinMarketCap calls (2 credits) and 13 LI.FI quotes");
    expect(render(screen([row("NVDAX", 196)]))).not.toContain("data-cost");
  });
});
