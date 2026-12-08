import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RowView, WrapperScreen } from "@despell-lab/cmc";

// The recorded LI.FI answer: 1 USDC -> NVDAc on Base for this buyer (cmc/test/fixtures).
const fixture = () => JSON.parse(readFileSync(new URL("../../../../cmc/test/fixtures/lifi-quote-buy-usdc-nvdac-base.json", import.meta.url), "utf8"));
const NVDAC = "0xb20000000000000000000078ee7ce2fE4908108C";
const RNVDA = "0x0a85b6ebe3c150a1979a65656e304033d62b1e12";
const BUYER = "0x552008c0f6870c2f77e5cC1d2eb9bdff03e30Ea0";

const row = (symbol: string, chainId: number, address: string, buy: RowView["buy"]): RowView => ({
  key: `${chainId}:${address}`,
  symbol,
  issuer: "Issuer",
  chainName: "Chain",
  chainId,
  address,
  cmcPriceUsd: 151,
  volume24hUsd: 1,
  receivedUsd: 99.7,
  premiumPct: 0.1,
  shortfallUsd: 0.3,
  knownCostUsd: 0.25,
  priceGapUsd: 0.05,
  badges: [],
  bestBlocked: null,
  buy,
});

// 1 USDC buys about 0.00659 NVDAc, so about $151.6 a token: the reference price is set near it.
let referencePriceUsd = 151.5;
const screen = (): WrapperScreen => ({
  asset: { rwaId: 2, symbol: "NVDA", name: "Nvidia Corp" },
  spendUsd: 100,
  referencePriceUsd,
  pricesAsOf: "2026-12-02T16:40:00.000Z",
  quotedAt: "2026-12-02T16:41:00.000Z",
  incomplete: 0,
  noBest: null,
  // DeSpell cannot buy NVDAc here: the buy card does not depend on that.
  rows: [row("NVDAc", 8453, NVDAC.toLowerCase(), { kind: "disabled", reason: "not_on_despell" }), row("rNVDA", 42161, RNVDA, { kind: "enabled" })],
  folded: [],
});

const target = { ok: true as const, url: "https://app.despell.io/api/mcp", host: "app.despell.io", production: true };
let stale = false;
const getWrapperScreen = vi.fn(async (_symbol?: string) => ({ kind: "screen" as const, screen: screen(), target, backingOffUntil: null, stale }));
const reserveLifiQuotes = vi.fn((_n: number) => true);
vi.mock("@/lib/cmc-screen", () => ({ getWrapperScreen: (symbol?: string) => getWrapperScreen(symbol), reserveLifiQuotes: (n: number) => reserveLifiQuotes(n) }));
let trackOpen = true;
vi.mock("@/lib/open-tracks", () => ({ isOpen: (track: string) => (track === "cmc" ? trackOpen : !trackOpen) }));

let lifiCalls: URL[];
function lifi(answer: (url: URL) => { status?: number; body: unknown }) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    lifiCalls.push(url);
    const { status = 200, body } = answer(url);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
}

async function load() {
  vi.resetModules();
  return (await import("./actions")).quoteWrapperBuy;
}

const INPUT = { stock: "NVDA", chainId: 8453, tokenAddress: NVDAC, amountUsd: 1, account: BUYER };

beforeEach(() => {
  trackOpen = true;
  stale = false;
  referencePriceUsd = 151.5;
  lifiCalls = [];
  getWrapperScreen.mockClear();
  // Back to always true, also after a test that set it to refuse.
  reserveLifiQuotes.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("quoteWrapperBuy", () => {
  it("asks LI.FI for the buyer's own 1 USDC route and returns the checked quote with its value at CMC's price", async () => {
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const r = await (await load())(INPUT);
    expect(r.status).toBe("ready");
    if (r.status !== "ready") return;
    expect(r.quote.receive).toMatchObject({ symbol: "NVDAc", amount: "659474", minAmount: "656177" });
    expect(r.quote.tx.to).toBe("0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE");
    expect(r.minValueUsd).toBeCloseTo(0.00656177 * 151.5, 6);
    const p = lifiCalls[0]!.searchParams;
    expect([p.get("fromAmount"), p.get("fromAddress"), p.get("toAddress"), p.get("toToken")]).toEqual(["1000000", BUYER, BUYER, NVDAC]);
  });

  it("measures the picked stock's screen and takes each quote from the ranking's LI.FI budget", async () => {
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const quote = await load();
    expect((await quote(INPUT)).status).toBe("ready");
    expect(getWrapperScreen).toHaveBeenLastCalledWith("NVDA");
    expect(reserveLifiQuotes.mock.calls).toEqual([[1]]);
    reserveLifiQuotes.mockReturnValueOnce(false);
    expect(await quote(INPUT)).toMatchObject({ status: "error", message: expect.stringContaining("used its LI.FI quotes") });
    expect(lifiCalls).toHaveLength(1);
  });

  it("a quote the shared LI.FI budget refuses uses up none of this action's own limits", async () => {
    vi.stubEnv("LIFI_API_KEY", "");
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const quote = await load();
    // More refusals than the keyless share (20) and the per-minute cap (30) hold, then the budget has room again.
    reserveLifiQuotes.mockReturnValue(false);
    for (let i = 0; i < 35; i++) expect(await quote(INPUT)).toMatchObject({ status: "error", message: expect.stringContaining("used its LI.FI quotes") });
    reserveLifiQuotes.mockReturnValue(true);
    expect((await quote(INPUT)).status).toBe("ready");
    expect(lifiCalls).toHaveLength(1);
  });

  it("takes a quote against a kept (stale) screen only within 30 minutes of its measurement", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const quote = await load();
    stale = true; // measured at 16:41:00
    vi.setSystemTime(new Date("2026-12-02T17:11:00.000Z"));
    expect((await quote(INPUT)).status).toBe("ready");
    vi.setSystemTime(new Date("2026-12-02T17:11:01.000Z"));
    expect(await quote(INPUT)).toMatchObject({ status: "error", message: expect.stringContaining("NVDA was last measured over 30 minutes ago") });
    expect(lifiCalls).toHaveLength(1);
    expect(reserveLifiQuotes).toHaveBeenCalledTimes(1);
    // A screen the cache serves as current is never refused for its age.
    stale = false;
    expect((await quote(INPUT)).status).toBe("ready");
  });

  it("refuses a route whose minimum is worth more than 5% less than the stock at CMC's price", async () => {
    referencePriceUsd = 144; // 0.00656177 x 144 = $0.945, 5.5% short of $1
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const r = await (await load())(INPUT);
    expect(r).toMatchObject({ status: "error", message: expect.stringContaining("guarantees $0.94 of the stock for 1 USDC") });
    expect(r.status === "error" && r.message).toContain("5.5% less; the card stops above 5%");
  });

  it("refuses an answer LI.FI built for another wallet", async () => {
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const r = await (await load())({ ...INPUT, account: "0x000000000000000000000000000000000000bEEF" });
    expect(r).toMatchObject({ status: "error", message: expect.stringContaining("did not match") });
  });

  it("refuses amounts off the card, rows off the list, other chains and a moved-on list without asking LI.FI", async () => {
    const f = lifi(() => ({ body: fixture() }));
    vi.stubGlobal("fetch", f);
    const quote = await load();
    for (const bad of [
      { ...INPUT, amountUsd: 5 },
      { ...INPUT, amountUsd: 1000 },
      { ...INPUT, tokenAddress: "0x0000000000000000000000000000000000000001" },
      { ...INPUT, chainId: 137 },
      { ...INPUT, account: "0x123" },
      { ...INPUT, stock: "TSLA" },
      { ...INPUT, stock: 5 as never },
    ]) {
      expect((await quote(bad)).status).toBe("error");
    }
    expect(f).not.toHaveBeenCalled();
    expect(reserveLifiQuotes).not.toHaveBeenCalled();
  });

  it("says LI.FI has no route on a 404, and caps quotes per minute", async () => {
    vi.stubEnv("LIFI_API_KEY", "test-key");
    vi.stubGlobal("fetch", lifi(() => ({ status: 404, body: { message: "No available quotes" } })));
    const quote = await load();
    expect(await quote(INPUT)).toMatchObject({ status: "error", message: expect.stringContaining("no route") });
    for (let i = 1; i < 30; i++) await quote(INPUT);
    expect(lifiCalls).toHaveLength(30);
    expect(await quote(INPUT)).toMatchObject({ status: "error", message: expect.stringContaining("Many quotes") });
    expect(lifiCalls).toHaveLength(30);
  });

  it("without a LI.FI key, keeps buy quotes to their share of LI.FI's free limit", async () => {
    vi.stubEnv("LIFI_API_KEY", "");
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const quote = await load();
    for (let i = 0; i < 20; i++) expect((await quote(INPUT)).status).toBe("ready");
    expect(await quote(INPUT)).toMatchObject({ status: "error", message: expect.stringContaining("free limit") });
    expect(lifiCalls).toHaveLength(20);
  });

  it("takes a mixed-case account only with a valid checksum, before asking LI.FI", async () => {
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    const quote = await load();
    expect(await quote({ ...INPUT, account: "0x552008C0f6870c2f77e5cC1d2eb9bdff03e30Ea0" })).toEqual({ status: "error", message: "Connect a wallet first." });
    expect(lifiCalls).toHaveLength(0);
    // All lowercase carries no checksum: taken, and sent to LI.FI checksummed.
    expect((await quote({ ...INPUT, account: BUYER.toLowerCase() })).status).toBe("ready");
    expect(lifiCalls[0]!.searchParams.get("fromAddress")).toBe(BUYER);
    expect(lifiCalls).toHaveLength(1);
  });

  it("does nothing while its track is closed", async () => {
    trackOpen = false;
    vi.stubGlobal("fetch", lifi(() => ({ body: fixture() })));
    await expect((await load())(INPUT)).rejects.toThrow();
    expect(lifiCalls).toHaveLength(0);
  });
});
