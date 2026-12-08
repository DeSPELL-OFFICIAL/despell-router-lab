// Route cost from LI.FI's public quote API (no key). We ask: "pay this much
// USDC on chain X, receive token T on chain X" and read how many tokens come
// out and what the route costs on top. Nothing is signed or sent; the
// fromAddress below is only a placeholder LI.FI requires to build a quote.
// Reference: https://docs.li.fi/api-reference/get-a-quote-for-a-token-transfer

import { USDC } from "./chains.ts";
import { fromBaseUnits, toBaseUnits } from "./units.ts";

export const LIFI_QUOTE_URL = "https://li.quest/v1/quote";
const QUOTE_ONLY_ADDRESS = "0x000000000000000000000000000000000000dEaD";

export interface QuoteRequest {
  chainId: number;
  tokenAddress: string;
  spendUsd: number;
}

export interface RouteQuote {
  /** Tokens received, after fees taken inside the route. */
  tokensOut: number;
  /** Network gas the sender pays on top, in USD. */
  gasUsd: number;
  /** Fees the sender pays on top of the spend (`included: false`), in USD. */
  extraFeeUsd: number;
  /** Fees already taken out of tokensOut (`included: true`), in USD. Display only. */
  feeUsd: number;
  /** Which DEX or aggregator LI.FI picked. */
  tool: string;
  source: "lifi";
}

export type RouteQuoter = (req: QuoteRequest) => Promise<RouteQuote>;

/** The quote source answered, and it has no route for this pair. */
export class NoRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoRouteError";
  }
}

/** The quote source cannot price this chain at all (no pay token wired). */
export class UnsupportedChainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedChainError";
  }
}

/** The quote could not be fetched (rate limit, server error, network). Says nothing about the route. */
export class QuoteFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuoteFailedError";
  }
}

/** A quote came back, but without the cost fields needed to price it fully. */
export class QuoteIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuoteIncompleteError";
  }
}

interface LifiCost {
  amountUSD?: string | number;
  included?: boolean;
}

export interface LifiQuoteResponse {
  tool?: string;
  action?: { toToken?: { decimals?: number } };
  estimate?: {
    toAmount?: string;
    gasCosts?: LifiCost[];
    feeCosts?: LifiCost[];
  };
  message?: string;
}

/** A cost's USD amount, or null when it is missing, not a number, or negative. */
const usdOf = (c: LifiCost): number | null => {
  if (typeof c.amountUSD === "number") return Number.isFinite(c.amountUSD) && c.amountUSD >= 0 ? c.amountUSD : null;
  // Number(" ") is 0, so blank strings must be caught before converting.
  const raw = c.amountUSD?.trim();
  if (!raw) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : null;
};

export function parseLifiQuote(body: LifiQuoteResponse): RouteQuote {
  const toAmount = body.estimate?.toAmount;
  const decimals = body.action?.toToken?.decimals;
  if (!toAmount || decimals == null) {
    throw new QuoteFailedError(body.message ?? "LI.FI returned no estimate");
  }

  // Missing cost fields must not quietly count as $0 or as "already included":
  // both would favour this route. Such a quote is incomplete instead.
  const gasCosts = body.estimate?.gasCosts ?? [];
  if (gasCosts.length === 0) throw new QuoteIncompleteError("quote has no gas cost");
  let gasUsd = 0;
  for (const g of gasCosts) {
    const v = usdOf(g);
    if (v == null) throw new QuoteIncompleteError("a gas cost has no valid USD amount");
    gasUsd += v;
  }
  let feeUsd = 0;
  let extraFeeUsd = 0;
  for (const f of body.estimate?.feeCosts ?? []) {
    const v = usdOf(f);
    if (v == null) throw new QuoteIncompleteError("a fee has no valid USD amount");
    // LI.FI: `included: true` is already in the quoted amounts; `false` is paid on top of fromAmount.
    if (f.included === true) feeUsd += v;
    else if (f.included === false) extraFeeUsd += v;
    else throw new QuoteIncompleteError("a fee does not say whether it is included");
  }

  return {
    tokensOut: fromBaseUnits(toAmount, decimals),
    gasUsd,
    extraFeeUsd,
    feeUsd,
    tool: body.tool ?? "unknown",
    source: "lifi",
  };
}

/** Longest wait honoured from a 429's Retry-After before the single retry. */
const MAX_RETRY_WAIT_MS = 5_000;
const DEFAULT_RETRY_WAIT_MS = 1_000;

function retryWaitMs(res: Response): number {
  // A missing or blank header would read as Number(null) = 0 and retry at once.
  const raw = res.headers.get("retry-after")?.trim();
  const seconds = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : DEFAULT_RETRY_WAIT_MS;
}

export interface LifiFetchOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Optional LI.FI API key for a higher rate limit; sent only as the x-lifi-api-key header. */
  apiKey?: string;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
}

/**
 * GETs one LI.FI quote URL and returns its JSON body. Shared by the ranking
 * quotes and the buy quotes (buy-quote.ts), so both treat errors the same way:
 * 404 is no route, anything else not OK is a failed quote.
 */
export async function fetchLifiQuote(url: URL, options: LifiFetchOptions = {}): Promise<unknown> {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const request = async (): Promise<Response> => {
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (options.apiKey) headers["x-lifi-api-key"] = options.apiKey;
      return await doFetch(url, { headers, signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
    } catch (err) {
      throw new QuoteFailedError(`LI.FI request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  let res = await request();
  // Rate limited: wait as asked (capped) and try once more; a second 429 is a failed quote.
  if (res.status === 429) {
    await sleep(retryWaitMs(res));
    res = await request();
  }
  const body = (await res.json().catch(() => ({}))) as LifiQuoteResponse;
  // 404 is LI.FI's QuoteNotFound. Anything else that is not OK (429 rate
  // limit, 5xx, 400) tells us nothing about whether a route exists.
  if (res.status === 404) throw new NoRouteError(body.message ?? "LI.FI found no route");
  if (!res.ok) throw new QuoteFailedError(`LI.FI HTTP ${res.status}${body.message ? `: ${body.message}` : ""}`);
  return body;
}

export function createLifiQuoter(options: LifiFetchOptions = {}): RouteQuoter {
  return async ({ chainId, tokenAddress, spendUsd }) => {
    const pay = USDC[chainId];
    if (!pay) throw new UnsupportedChainError(`no USDC configured for chain ${chainId}`);
    const url = new URL(LIFI_QUOTE_URL);
    url.searchParams.set("fromChain", String(chainId));
    url.searchParams.set("toChain", String(chainId));
    url.searchParams.set("fromToken", pay.address);
    url.searchParams.set("toToken", tokenAddress);
    url.searchParams.set("fromAmount", toBaseUnits(spendUsd.toFixed(pay.decimals), pay.decimals));
    url.searchParams.set("fromAddress", QUOTE_ONLY_ADDRESS);
    return parseLifiQuote((await fetchLifiQuote(url, options)) as LifiQuoteResponse);
  };
}
