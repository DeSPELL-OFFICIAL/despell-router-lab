import {
  createCmcClient,
  createDespellConnector,
  createLifiQuoter,
  findStock,
  listPickableStocks,
  loadWrapperScreen,
  type PickableStock,
  type WrapperScreen,
} from "@despell-lab/cmc";
import { createQuoteBudget, type QuoteBudget } from "./cmc-budget";
import {
  CMC_MEASURES_PER_DAY,
  CMC_SPEND_USD,
  CMC_STOCK_CANDIDATES,
  LIFI_QUOTE_BUDGET,
  cmcApiKey,
  despellConnectorTarget,
  lifiApiKey,
  type ConnectorTarget,
} from "./cmc-env";
import { createMeasureCache, type MeasureKind } from "./measure-cache";

/*
  The measured wrapper screens this server shows, one per stock, shared by the
  /cmc page and its Buy action (server only). The Buy action only accepts a
  row that the picked stock's screen shows as buyable, so a direct POST cannot
  ask for a link to anything else.

  Which stocks can be picked comes from CoinMarketCap (listPickableStocks: 3
  calls), kept for an hour. A ?symbol= outside that list is never measured, so
  a visitor cannot spend CoinMarketCap credits or LI.FI quotes on arbitrary
  tickers. Each stock's screen is kept as measure-cache says. A new
  measurement starts only when its quotes fit the per-process LI.FI budget
  (each request it sends then takes from that budget) and, for any stock but
  the default one, when the day's CoinMarketCap measurements are not used up
  (CMC_MEASURES_PER_DAY). When either has no room, the stock's last screen
  whose quotes all came back is shown until it does.
*/

/** What one measurement cost, counted at the HTTP layer. */
export type MeasureCost = {
  cmcCalls: number;
  /** As CoinMarketCap reports in each answer's status.credit_count. */
  cmcCredits: number;
  /** Requests sent to LI.FI's quote API, a 429 retry included. */
  lifiQuotes: number;
};

type Picker = { stocks: PickableStock[]; stock: PickableStock };

/** What holds a measurement back: the LI.FI quote budget, or the day's CoinMarketCap measurements. */
export type HeldBy = "lifi_quotes" | "cmc_measures";

export type ScreenResult =
  | ({
      kind: "screen";
      screen: WrapperScreen;
      target: Extract<ConnectorTarget, { ok: true }>;
      /** Set while quotes keep failing, or while `stale`: the screen is kept until then (ISO time). */
      backingOffUntil: string | null;
      /** True when this is an earlier measurement whose quotes all came back, kept because `heldBy` has no room to measure again. */
      stale: boolean;
      /** Set with `stale`: which limit holds the next measurement back. */
      heldBy?: HeldBy;
      cost: MeasureCost;
    } & Picker)
  /** `heldBy` has no room for this stock until `opensAt` (ISO time), and it has no earlier screen to show. */
  | ({ kind: "busy"; opensAt: string; heldBy: HeldBy } & Picker)
  /** ?symbol= names no stock in the list; nothing was measured. */
  | { kind: "unknown_symbol"; symbol: string; stocks: PickableStock[] }
  | { kind: "setup"; message: string }
  /** `stocks` is set when only the measurement failed, so another stock can still be picked. */
  | { kind: "error"; stocks: PickableStock[] | null };

const STOCK_LIST_TTL_MS = 60 * 60_000;
const STOCK_LIST_ERROR_TTL_MS = 60_000;
/** Longer than any CMC ticker; anything longer is not looked up. */
const MAX_SYMBOL_LENGTH = 16;

const zeroCost = (): MeasureCost => ({ cmcCalls: 0, cmcCredits: 0, lifiQuotes: 0 });

/**
 * A fetch that counts its calls (and CoinMarketCap's reported credits) into
 * `cost`. For LI.FI, each request first takes one from `budget`; when none is
 * left the request is not sent, and the quoter reports that quote as failed.
 */
function countingFetch(cost: MeasureCost, api: "cmc"): typeof fetch;
function countingFetch(cost: MeasureCost, api: "lifi", budget: QuoteBudget): typeof fetch;
function countingFetch(cost: MeasureCost, api: "cmc" | "lifi", budget?: QuoteBudget): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (api === "lifi") {
      if (!budget!.take(1)) throw new Error("this server's LI.FI quote budget is used up for now");
      cost.lifiQuotes += 1;
    } else cost.cmcCalls += 1;
    const res = await fetch(input, init);
    if (api === "cmc") {
      const body = (await res.clone().json().catch(() => null)) as { status?: { credit_count?: unknown } } | null;
      const credits = Number(body?.status?.credit_count);
      if (Number.isFinite(credits) && credits > 0) cost.cmcCredits += credits;
    }
    return res;
  }) as typeof fetch;
}

// ---- the stock list ---------------------------------------------------------

let stockList: { promise: Promise<PickableStock[]>; expiresAt: number } | null = null;

function getStocks(apiKey: string): Promise<PickableStock[]> {
  const t = Date.now();
  if (stockList && t < stockList.expiresAt) return stockList.promise;
  const entry = { promise: Promise.resolve<PickableStock[]>([]), expiresAt: t + STOCK_LIST_ERROR_TTL_MS };
  entry.promise = (async () => {
    const cost = zeroCost();
    try {
      const { stocks } = await listPickableStocks({
        cmc: createCmcClient({ apiKey, fetch: countingFetch(cost, "cmc") }),
        candidates: CMC_STOCK_CANDIDATES,
      });
      console.info("cmc stock list", { stocks: stocks.length, ...cost });
      if (stocks.length === 0) throw new Error("CoinMarketCap lists no stock with two or more quotable EVM wrappers");
      if (stockList === entry) entry.expiresAt = Date.now() + STOCK_LIST_TTL_MS;
      // Stocks that left the list are never measured again; drop what is kept for them.
      const listed = new Set(stocks.map((s) => s.rwaId));
      for (const id of screens.keys()) if (!listed.has(id)) screens.delete(id);
      for (const id of lastGood.keys()) if (!listed.has(id)) lastGood.delete(id);
      return stocks;
    } catch (err) {
      if (stockList === entry) entry.expiresAt = Date.now() + STOCK_LIST_ERROR_TTL_MS;
      throw err;
    }
  })();
  stockList = entry;
  return entry.promise;
}

// ---- LI.FI quote budget -----------------------------------------------------

const budgets: { keyless?: QuoteBudget; withKey?: QuoteBudget } = {};

function quoteBudget(withKey: boolean): QuoteBudget {
  const which = withKey ? "withKey" : "keyless";
  const { limit, windowMs } = LIFI_QUOTE_BUDGET[which];
  return (budgets[which] ??= createQuoteBudget(limit, windowMs));
}

/**
 * Reserves `n` LI.FI quotes from this process's budget, the one the ranking
 * uses. Anything else on the server that asks LI.FI for quotes should take
 * from it too, so together they stay under LI.FI's limit.
 */
export function reserveLifiQuotes(n: number): boolean {
  return quoteBudget(lifiApiKey() != null).take(n);
}

// ---- CoinMarketCap measurements per day ---------------------------------------

let measures: QuoteBudget | null = null;
const measureBudget = () => (measures ??= createQuoteBudget(CMC_MEASURES_PER_DAY, 24 * 60 * 60_000));

class BudgetFull extends Error {
  constructor(
    readonly heldBy: HeldBy,
    readonly opensAt: number,
  ) {
    super(heldBy === "lifi_quotes" ? "LI.FI quote budget is used up for this window" : "the day's CoinMarketCap measurements are used up");
  }
}

// ---- one screen per stock ---------------------------------------------------

type Measurement = { screen: WrapperScreen; cost: MeasureCost };

function classify({ screen }: Measurement): MeasureKind {
  if (screen.incomplete > 0) return "back_off";
  if (screen.rows.some((r) => r.buy.kind === "disabled" && r.buy.reason === "check_failed")) return "retry_soon";
  return "complete";
}

/** Keyed by rwa_id. Only listed stocks are measured, and a list refresh drops the rest. */
const screens = new Map<number, ReturnType<typeof createMeasureCache<Measurement>>>();
/**
 * The last measurement of each stock whose quotes all came back (complete, or only a DeSpell check failed), shown
 * while a limit has no room to measure it again. One whose quotes partly failed is not kept here, so it never
 * replaces a full ranking.
 */
const lastGood = new Map<number, Measurement>();

const screenCache = (rwaId: number) => {
  let cache = screens.get(rwaId);
  if (!cache) screens.set(rwaId, (cache = createMeasureCache<Measurement>(classify)));
  return cache;
};

/**
 * The measured screen for a stock from the picker list.
 * @param symbol the stock's ticker, any case; without one, the first listed
 * stock (the largest tokenized market cap) is measured.
 */
export async function getWrapperScreen(symbol?: string): Promise<ScreenResult> {
  const apiKey = cmcApiKey();
  if (!apiKey) return { kind: "setup", message: "Set CMC_PRO_API_KEY on the server to measure live prices." };
  const target = despellConnectorTarget();
  if (!target.ok) return { kind: "setup", message: target.error };

  let stocks: PickableStock[];
  try {
    stocks = await getStocks(apiKey);
  } catch (err) {
    // The detail (CMC's code and message, never the key) stays in the server log.
    console.error("cmc stock list failed", err instanceof Error ? err.message : err);
    return { kind: "error", stocks: null };
  }

  const wanted = symbol?.trim() ?? "";
  const stock = wanted === "" ? stocks[0]! : wanted.length <= MAX_SYMBOL_LENGTH ? findStock(stocks, wanted) : null;
  if (!stock) return { kind: "unknown_symbol", symbol: wanted.slice(0, MAX_SYMBOL_LENGTH), stocks };

  const lifiKey = lifiApiKey();
  try {
    const measured = await screenCache(stock.rwaId)(async () => {
      const budget = quoteBudget(lifiKey != null);
      // Start only when every wrapper's quote fits; each request then takes its own.
      if (!budget.fits(stock.evmWrappers)) throw new BudgetFull("lifi_quotes", budget.opensAt());
      // The default stock, the one /cmc opens with, is measured outside the day's cap: the page itself always goes on.
      const day = stock.rwaId === stocks[0]!.rwaId ? null : measureBudget();
      if (day && !day.take(1)) throw new BudgetFull("cmc_measures", day.opensAt());
      const takenIn = day?.opensAt() ?? 0;
      const cost = zeroCost();
      let screen: WrapperScreen;
      try {
        screen = await loadWrapperScreen({
          cmc: createCmcClient({ apiKey, fetch: countingFetch(cost, "cmc") }),
          quoter: createLifiQuoter({ fetch: countingFetch(cost, "lifi", budget), ...(lifiKey ? { apiKey: lifiKey } : {}) }),
          connector: createDespellConnector({ url: target.url }),
          symbol: stock.symbol,
          rwaId: stock.rwaId,
          spendUsd: CMC_SPEND_USD,
        });
      } catch (err) {
        // CoinMarketCap counts credits only for the answers it gives (an error costs none). A measurement that threw
        // before any was counted gives its place back, so failures do not use up the day; one that spent some keeps it.
        if (day && cost.cmcCredits === 0) day.giveBack(1, takenIn);
        throw err;
      }
      console.info("cmc measure", { symbol: stock.symbol, ...cost });
      const measurement = { screen, cost };
      if (classify(measurement) !== "back_off") lastGood.set(stock.rwaId, measurement);
      return measurement;
    });
    return {
      kind: "screen",
      screen: measured.value.screen,
      cost: measured.value.cost,
      target,
      backingOffUntil: measured.kind === "back_off" ? new Date(measured.nextMeasureAt).toISOString() : null,
      stale: false,
      stock,
      stocks,
    };
  } catch (err) {
    if (err instanceof BudgetFull) {
      const opensAt = new Date(err.opensAt).toISOString();
      const kept = lastGood.get(stock.rwaId);
      if (kept) return { kind: "screen", ...kept, target, backingOffUntil: opensAt, stale: true, heldBy: err.heldBy, stock, stocks };
      return { kind: "busy", opensAt, heldBy: err.heldBy, stock, stocks };
    }
    console.error("cmc compare failed", stock.symbol, err instanceof Error ? err.message : err);
    return { kind: "error", stocks };
  }
}
