import { BUY_SLIPPAGE } from "@despell-lab/cmc";

/*
  The /cmc buy card's fixed numbers, shared by the server action that quotes
  a buy and the card that signs it.
*/

/** The slippage the buy quote asks LI.FI for, in percent (0.5). */
export const BUY_SLIPPAGE_PCT = BUY_SLIPPAGE * 100;

/** The amounts a buyer can pick, in USDC. The ranking is measured for the largest. */
export const BUY_AMOUNTS_USD = [1, 10, 100] as const;
export type BuyAmountUsd = (typeof BUY_AMOUNTS_USD)[number];
export const isBuyAmount = (n: unknown): n is BuyAmountUsd => typeof n === "number" && (BUY_AMOUNTS_USD as readonly number[]).includes(n);

/**
 * A quote is refused when the least it promises, valued at CoinMarketCap's
 * reference price for the stock, is more than this much below what the buyer
 * pays. The ranking only lists routes within 3% of that price, so a quote that
 * guarantees less than this is not the route the list showed.
 */
export const MAX_MIN_SHORT_PCT = 5;

/**
 * A quote is checked against the screen's CoinMarketCap price. While a limit holds a stock's next measurement back,
 * its last screen is shown however old it is, but quotes are taken against it only this long after it was measured:
 * as long as the oldest screen the measure cache serves as current (30 minutes, the longest back-off).
 */
export const MAX_STALE_SCREEN_MS = 30 * 60_000;

/** How long a quote may be signed from: signing stops 60 s before (sign-loop.ts), so about two minutes. */
export const QUOTE_TTL_MS = 180_000;

/** Buy quotes one server process asks LI.FI for per minute (they share its rate limit with the ranking). */
export const BUY_QUOTES_PER_MINUTE = 30;

/**
 * Without a LI.FI key, LI.FI allows about 75 quotes per two hours for this server, the ranking's included (about 13 per
 * measure). Buy quotes then get at most this many per window, so visitors cannot use up what the list needs.
 */
export const BUY_QUOTES_KEYLESS = 20;
export const KEYLESS_WINDOW_MS = 2 * 60 * 60 * 1000;

/** The least the quote promises, valued at the reference price, as a share of the spend below 1 (0.03 = 3% short). */
export function minShortFraction(minTokens: number, referencePriceUsd: number, spendUsd: number): number {
  return 1 - (minTokens * referencePriceUsd) / spendUsd;
}
