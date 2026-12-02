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
  tickers. Each stock's screen is kept as measure-cache says, and a new
  measurement first reserves its LI.FI quotes from a per-process budget.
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

export type ScreenResult =
  | ({
      kind: "screen";
      screen: WrapperScreen;
      target: Extract<ConnectorTarget, { ok: true }>;
      /** Set while quotes keep failing: the cached screen is kept until then (ISO time). */
      backingOffUntil: string | null;
      cost: MeasureCost;
    } & Picker)
  /** The LI.FI quote budget has no room for this stock until `opensAt` (ISO time). */
  | ({ kind: "busy"; opensAt: string } & Picker)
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

/** A fetch that counts its calls (and CoinMarketCap's reported credits) into `cost`. */
function countingFetch(cost: MeasureCost, api: "cmc" | "lifi"): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (api === "lifi") cost.lifiQuotes += 1;
    else cost.cmcCalls += 1;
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

class BudgetFull extends Error {
  constructor(readonly opensAt: number) {
    super("LI.FI quote budget is used up for this window");
  }
}

// ---- one screen per stock ---------------------------------------------------

type Measurement = { screen: WrapperScreen; cost: MeasureCost };

function classify({ screen }: Measurement): MeasureKind {
  if (screen.incomplete > 0) return "back_off";
  if (screen.rows.some((r) => r.buy.kind === "disabled" && r.buy.reason === "check_failed")) return "retry_soon";
  return "complete";
}

/** Keyed by rwa_id. Bounded: only listed stocks are ever measured. */
const screens = new Map<number, ReturnType<typeof createMeasureCache<Measurement>>>();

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
      if (!budget.take(stock.evmWrappers)) throw new BudgetFull(budget.opensAt());
      const cost = zeroCost();
      const screen = await loadWrapperScreen({
        cmc: createCmcClient({ apiKey, fetch: countingFetch(cost, "cmc") }),
        quoter: createLifiQuoter({ fetch: countingFetch(cost, "lifi"), ...(lifiKey ? { apiKey: lifiKey } : {}) }),
        connector: createDespellConnector({ url: target.url }),
        symbol: stock.symbol,
        rwaId: stock.rwaId,
        spendUsd: CMC_SPEND_USD,
      });
      console.info("cmc measure", { symbol: stock.symbol, ...cost });
      return { screen, cost };
    });
    return {
      kind: "screen",
      screen: measured.value.screen,
      cost: measured.value.cost,
      target,
      backingOffUntil: measured.kind === "back_off" ? new Date(measured.nextMeasureAt).toISOString() : null,
      stock,
      stocks,
    };
  } catch (err) {
    if (err instanceof BudgetFull) return { kind: "busy", opensAt: new Date(err.opensAt).toISOString(), stock, stocks };
    console.error("cmc compare failed", stock.symbol, err instanceof Error ? err.message : err);
    return { kind: "error", stocks };
  }
}
