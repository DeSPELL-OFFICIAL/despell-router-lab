import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadScreenOptions, PickableStock, RowView, WrapperScreen } from "@despell-lab/cmc";

const stock = (symbol: string, rwaId: number, evmWrappers: number): PickableStock => ({
  rwaId,
  symbol,
  name: `${symbol} Inc`,
  tokenizedMarketCapUsd: 1e8 / rwaId,
  evmWrappers,
  issuers: 4,
});

let stocks: PickableStock[];
/** The default stock D, X to W, and F0 to F199: none asks LI.FI for anything, so only the day's cap counts. */
const manyStocks = () => [
  ...["D", "X", "Y", "Z", "W"].map((s, i) => stock(s, i + 1, 0)),
  ...Array.from({ length: 200 }, (_, i) => stock(`F${i}`, i + 10, 0)),
];
/** A ranking whose quotes all came back but whose DeSpell check failed (measured again after a minute). */
const checkFailed = (opts: LoadScreenOptions): WrapperScreen => ({
  asset: { rwaId: opts.rwaId!, symbol: opts.symbol, name: `${opts.symbol} Inc` },
  spendUsd: 100,
  referencePriceUsd: 100,
  pricesAsOf: "2026-12-03T00:00:00.000Z",
  quotedAt: "2026-12-03T00:00:10.000Z",
  incomplete: 0,
  noBest: null,
  rows: [
    {
      key: "8453:0x01",
      symbol: `${opts.symbol}x`,
      issuer: "Issuer",
      chainName: "Base",
      chainId: 8453,
      address: "0x0000000000000000000000000000000000000001",
      cmcPriceUsd: 100,
      volume24hUsd: 1,
      receivedUsd: 99.5,
      premiumPct: 0.1,
      shortfallUsd: 0.5,
      knownCostUsd: 0.4,
      priceGapUsd: 0.1,
      badges: [],
      bestBlocked: null,
      buy: { kind: "disabled", reason: "check_failed" },
    } satisfies RowView,
  ],
  folded: [],
});
const listPickableStocks = vi.fn<(opts: unknown) => Promise<{ stocks: PickableStock[]; listedAt: string }>>(async () => ({
  stocks,
  listedAt: "2026-12-02T16:45:11.743Z",
}));
/** How many quotes a measurement asks for, when not the stock's listed wrapper count. */
let quotesAsked: Record<string, number>;
let lifiSent: number;
const loadWrapperScreen = vi.fn(async (opts: LoadScreenOptions): Promise<WrapperScreen> => {
  // Like the real one: one quote per wrapper, a failed quote is a row, not a throw.
  const n = quotesAsked[opts.symbol] ?? stocks.find((s) => s.symbol === opts.symbol)!.evmWrappers;
  for (let i = 0; i < n; i++) {
    await opts.quoter({ chainId: 8453, tokenAddress: `0x${String(i + 1).padStart(40, "0")}`, spendUsd: 100 }).catch(() => null);
  }
  return {
    asset: { rwaId: opts.rwaId!, symbol: opts.symbol, name: `${opts.symbol} Inc` },
    spendUsd: opts.spendUsd!,
    referencePriceUsd: 100,
    pricesAsOf: "2026-12-02T16:45:00.000Z",
    quotedAt: "2026-12-02T16:45:20.000Z",
    incomplete: 0,
    noBest: null,
    rows: [],
    folded: [],
  };
});

vi.mock("@despell-lab/cmc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@despell-lab/cmc")>();
  return {
    ...real,
    listPickableStocks: (o: unknown) => listPickableStocks(o as never),
    loadWrapperScreen: (o: LoadScreenOptions) => loadWrapperScreen(o),
  };
});

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("CMC_PRO_API_KEY", "test-key-not-real");
  vi.stubEnv("LIFI_API_KEY", "");
  vi.stubEnv("DESPELL_MCP_URL", "");
  stocks = [stock("NVDA", 2, 13), stock("TSLA", 14, 15), stock("NBIS", 254, 3)];
  quotesAsked = {};
  lifiSent = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "li.quest") {
        lifiSent += 1;
        return new Response(JSON.stringify({ message: "No available quotes" }), { status: 404 });
      }
      return new Response(JSON.stringify({ data: { rwa_assets: [] }, status: { timestamp: "t", error_code: "0", error_message: "", elapsed: 1, credit_count: 1 } }));
    }),
  );
  listPickableStocks.mockClear();
  loadWrapperScreen.mockClear();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const load = async () => (await import("./cmc-screen")).getWrapperScreen;

describe("getWrapperScreen", () => {
  it("without a symbol, measures the first listed stock, by its CMC id", async () => {
    const get = await load();
    const r = await get();
    expect(r.kind).toBe("screen");
    if (r.kind !== "screen") return;
    expect(r.stock.symbol).toBe("NVDA");
    expect(r.stocks.map((s) => s.symbol)).toEqual(["NVDA", "TSLA", "NBIS"]);
    expect(loadWrapperScreen).toHaveBeenCalledTimes(1);
    expect(loadWrapperScreen.mock.calls[0]![0]).toMatchObject({ symbol: "NVDA", rwaId: 2, spendUsd: 100 });
  });

  it("the default follows CoinMarketCap's list, not a fixed ticker", async () => {
    stocks = [stock("TSLA", 14, 15), stock("NVDA", 2, 13)];
    const r = await (await load())();
    expect(r.kind === "screen" && r.stock.symbol).toBe("TSLA");
  });

  it("measures the picked stock, any case", async () => {
    const r = await (await load())(" tsla ");
    expect(r.kind === "screen" && r.screen.asset.symbol).toBe("TSLA");
    expect(loadWrapperScreen.mock.calls[0]![0]).toMatchObject({ symbol: "TSLA", rwaId: 14 });
  });

  it("a symbol outside the list is not measured", async () => {
    const get = await load();
    for (const s of ["AAPL", "x".repeat(200), "NVDA;DROP"]) {
      const r = await get(s);
      expect(r.kind).toBe("unknown_symbol");
      if (r.kind === "unknown_symbol") {
        expect(r.symbol.length).toBeLessThanOrEqual(16);
        expect(r.stocks).toHaveLength(3);
      }
    }
    expect(loadWrapperScreen).not.toHaveBeenCalled();
  });

  it("keeps one screen per stock and the list for every view", async () => {
    const get = await load();
    await get("NVDA");
    await get("NVDA");
    await get("TSLA");
    await get();
    expect(loadWrapperScreen.mock.calls.map((c) => c[0].symbol)).toEqual(["NVDA", "TSLA"]);
    expect(listPickableStocks).toHaveBeenCalledTimes(1);
  });

  it("without a LI.FI key, does not start a stock whose quotes no longer fit in 70, and says when it can", async () => {
    stocks = [stock("A", 1, 30), stock("B", 2, 30), stock("C", 3, 30), stock("D", 4, 10)];
    const get = await load();
    expect((await get("A")).kind).toBe("screen");
    expect((await get("B")).kind).toBe("screen");
    const c = await get("C");
    expect(c.kind).toBe("busy");
    if (c.kind === "busy") {
      expect(c.stock.symbol).toBe("C");
      expect(Date.parse(c.opensAt) - Date.now()).toBeGreaterThan(110 * 60_000);
    }
    // A smaller stock still fits; the measured ones are still shown.
    expect((await get("D")).kind).toBe("screen");
    expect((await get("A")).kind).toBe("screen");
    expect(loadWrapperScreen.mock.calls.map((x) => x[0].symbol)).toEqual(["A", "B", "D"]);
    expect(lifiSent).toBe(70);
  });

  it("never sends more LI.FI requests than the budget, even when a stock has more wrappers than listed", async () => {
    stocks = [stock("A", 1, 60), stock("B", 2, 5)];
    quotesAsked = { B: 15 }; // CMC added wrappers since the list was made
    const get = await load();
    await get("A");
    const b = await get("B");
    expect(lifiSent).toBe(70);
    expect(b.kind === "screen" && b.cost.lifiQuotes).toBe(10);
  });

  it("a measurement that fails before quoting spends nothing", async () => {
    stocks = [stock("A", 1, 30), stock("B", 2, 30), stock("C", 3, 30), stock("D", 4, 70)];
    loadWrapperScreen.mockRejectedValueOnce(new Error("CoinMarketCap error 500"));
    loadWrapperScreen.mockRejectedValueOnce(new Error("CoinMarketCap error 500"));
    loadWrapperScreen.mockRejectedValueOnce(new Error("CoinMarketCap error 500"));
    const get = await load();
    for (const s of ["A", "B", "C"]) expect((await get(s)).kind).toBe("error");
    expect((await get("D")).kind).toBe("screen");
    expect(lifiSent).toBe(70);
  });

  it("when a measured stock no longer fits, its last screen is shown as stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T00:00:00.000Z"));
    stocks = [stock("A", 1, 13), stock("B", 2, 57)];
    const get = await load();
    expect((await get("A")).kind).toBe("screen");
    expect((await get("B")).kind).toBe("screen");
    vi.setSystemTime(new Date("2026-12-03T00:06:00.000Z")); // past A's 5-minute cache, inside the 2-hour window
    const a = await get("A");
    expect(a.kind).toBe("screen");
    if (a.kind === "screen") {
      expect(a.stale).toBe(true);
      expect(a.backingOffUntil).toBe("2026-12-03T02:00:00.000Z");
      expect(a.screen.asset.symbol).toBe("A");
    }
    expect(loadWrapperScreen).toHaveBeenCalledTimes(2);
  });

  it("does not keep a measurement whose quotes partly failed as the last screen, so it never replaces a full ranking", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T00:00:00.000Z"));
    stocks = [stock("A", 1, 13), stock("B", 2, 44)];
    const get = await load();
    expect((await get("A")).kind).toBe("screen"); // complete: 13 quotes
    vi.setSystemTime(new Date("2026-12-03T00:06:00.000Z")); // past A's 5-minute cache
    loadWrapperScreen.mockImplementationOnce(async (opts) => {
      for (let i = 0; i < 13; i++) await opts.quoter({ chainId: 8453, tokenAddress: `0x${String(i + 1).padStart(40, "0")}`, spendUsd: 100 }).catch(() => null);
      return { asset: { rwaId: 1, symbol: "A", name: "A Inc" }, spendUsd: 100, referencePriceUsd: 100, pricesAsOf: "", quotedAt: "2026-12-03T00:06:00.000Z", incomplete: 2, noBest: "incomplete", rows: [], folded: [] };
    });
    const partial = await get("A");
    expect(partial.kind === "screen" && partial.screen.incomplete).toBe(2);
    expect((await get("B")).kind).toBe("screen"); // 13 + 13 + 44 = 70: the budget is full
    vi.setSystemTime(new Date("2026-12-03T00:12:00.000Z")); // past the partial one's 5-minute back-off
    const a = await get("A");
    expect(a).toMatchObject({ kind: "screen", stale: true, heldBy: "lifi_quotes" });
    if (a.kind === "screen") {
      expect(a.screen.incomplete).toBe(0);
      expect(a.screen.quotedAt).toBe("2026-12-02T16:45:20.000Z");
    }
    expect(loadWrapperScreen).toHaveBeenCalledTimes(3);
  });

  it("starts at most 192 measurements a day for stocks other than the default, and always measures the default", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T00:00:00.000Z"));
    stocks = manyStocks();
    const get = await load();
    for (let i = 0; i < 192; i++) expect((await get(`F${i}`)).kind).toBe("screen");
    expect(await get("F192")).toMatchObject({ kind: "busy", heldBy: "cmc_measures", opensAt: "2026-12-04T00:00:00.000Z" });
    vi.setSystemTime(new Date("2026-12-03T00:06:00.000Z")); // past F0's 5-minute cache
    expect(await get("F0")).toMatchObject({ kind: "screen", stale: true, heldBy: "cmc_measures", backingOffUntil: "2026-12-04T00:00:00.000Z" });
    expect(loadWrapperScreen).toHaveBeenCalledTimes(192);
    // The default stock goes on, on the bare page and by its symbol, measured again once its cache is over.
    expect(await get()).toMatchObject({ kind: "screen", stale: false, stock: { symbol: "D" } });
    vi.setSystemTime(new Date("2026-12-03T00:12:00.000Z"));
    expect(await get("D")).toMatchObject({ kind: "screen", stale: false });
    expect(loadWrapperScreen).toHaveBeenCalledTimes(194);
    vi.setSystemTime(new Date("2026-12-04T00:00:00.000Z")); // the next day
    expect(await get("F192")).toMatchObject({ kind: "screen", stale: false });
    expect(loadWrapperScreen).toHaveBeenCalledTimes(195);
  });

  it("keeps a ranking whose DeSpell check failed as the last screen, so a full day shows it instead of busy", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T00:00:00.000Z"));
    stocks = manyStocks();
    const get = await load();
    loadWrapperScreen.mockImplementationOnce(async (opts) => checkFailed(opts));
    expect(await get("X")).toMatchObject({ kind: "screen", stale: false });
    for (let i = 0; i < 191; i++) expect((await get(`F${i}`)).kind).toBe("screen");
    vi.setSystemTime(new Date("2026-12-03T00:02:00.000Z")); // past X's 1-minute retry
    const x = await get("X");
    expect(x).toMatchObject({ kind: "screen", stale: true, heldBy: "cmc_measures" });
    expect(x.kind === "screen" && x.screen.rows.map((r) => r.buy)).toEqual([{ kind: "disabled", reason: "check_failed" }]);
    expect(loadWrapperScreen).toHaveBeenCalledTimes(192);
  });

  it("a measurement that fails before CoinMarketCap counts a credit gives its place back; one that spent a credit keeps it", async () => {
    stocks = manyStocks();
    const get = await load();
    for (let i = 0; i < 190; i++) expect((await get(`F${i}`)).kind).toBe("screen");
    // CoinMarketCap answered (1 credit), then the measurement threw: its place stays used (191).
    loadWrapperScreen.mockImplementationOnce(async (opts) => {
      await opts.cmc.rwaQuotesLatest({ rwaId: opts.rwaId! });
      throw new Error("no reference price for X");
    });
    expect((await get("X")).kind).toBe("error");
    // CoinMarketCap errors count no credit: these give their places back.
    for (const s of ["Y", "Z", "W"]) {
      loadWrapperScreen.mockRejectedValueOnce(new Error("CoinMarketCap error 500"));
      expect((await get(s)).kind).toBe("error");
    }
    expect((await get("F190")).kind).toBe("screen"); // 192
    expect(await get("F191")).toMatchObject({ kind: "busy", heldBy: "cmc_measures" });
    expect(loadWrapperScreen).toHaveBeenCalledTimes(195);
  });

  it("with a LI.FI key, the budget is per minute", async () => {
    vi.stubEnv("LIFI_API_KEY", "lifi-test-key-not-real");
    stocks = [stock("A", 1, 50), stock("B", 2, 50)];
    const get = await load();
    expect((await get("A")).kind).toBe("screen");
    const b = await get("B");
    expect(b.kind).toBe("busy");
    if (b.kind === "busy") expect(Date.parse(b.opensAt) - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it("counts the CoinMarketCap calls, credits and LI.FI quotes a measurement made", async () => {
    loadWrapperScreen.mockImplementationOnce(async (opts) => {
      await opts.cmc.rwaQuotesLatest({ rwaId: opts.rwaId! });
      await opts.cmc.rwaQuotesLatest({ rwaId: opts.rwaId! });
      for (const tokenAddress of ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002"]) {
        await opts.quoter({ chainId: 8453, tokenAddress, spendUsd: 100 }).catch(() => null);
      }
      return { asset: { rwaId: 2, symbol: "NVDA", name: "Nvidia" }, spendUsd: 100, referencePriceUsd: 1, pricesAsOf: "", quotedAt: "", incomplete: 0, noBest: null, rows: [], folded: [] };
    });
    const r = await (await load())("NVDA");
    expect(r.kind === "screen" && r.cost).toEqual({ cmcCalls: 2, cmcCredits: 2, lifiQuotes: 2 });
  });

  it("a failed stock list is an error with nothing to pick", async () => {
    listPickableStocks.mockRejectedValueOnce(new Error("CoinMarketCap error 1002"));
    const r = await (await load())();
    expect(r).toEqual({ kind: "error", stocks: null });
  });

  it("a failed measurement still offers the other stocks", async () => {
    loadWrapperScreen.mockRejectedValueOnce(new Error("CoinMarketCap error 500"));
    const r = await (await load())("TSLA");
    expect(r.kind).toBe("error");
    expect(r.kind === "error" && r.stocks?.map((s) => s.symbol)).toEqual(["NVDA", "TSLA", "NBIS"]);
  });

  it("asks for setup before calling anyone", async () => {
    vi.stubEnv("CMC_PRO_API_KEY", "");
    expect((await (await load())()).kind).toBe("setup");
    expect(listPickableStocks).not.toHaveBeenCalled();
  });
});
