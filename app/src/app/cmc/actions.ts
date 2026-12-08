"use server";

import { notFound } from "next/navigation";
import {
  BuyQuoteMismatchError,
  createDespellConnector,
  createLifiBuyQuoter,
  DespellConnectorError,
  NoRouteError,
  prepareWrapperBuy,
  USDC,
  type BuyQuote,
} from "@despell-lab/cmc";
import { formatUnits, getAddress, isAddress, parseUnits } from "viem";
import { createQuoteBudget } from "@/lib/cmc-budget";
import { buyChain } from "@/lib/cmc-buy/chains";
import {
  BUY_QUOTES_KEYLESS,
  BUY_QUOTES_PER_MINUTE,
  isBuyAmount,
  KEYLESS_WINDOW_MS,
  MAX_MIN_SHORT_PCT,
  MAX_STALE_SCREEN_MS,
  minShortFraction,
} from "@/lib/cmc-buy/limits";
import { BUY_LINKS_PER_MINUTE, CMC_SPEND_USD, lifiApiKey } from "@/lib/cmc-env";
import { getWrapperScreen, reserveLifiQuotes } from "@/lib/cmc-screen";
import { isOpen } from "@/lib/open-tracks";
import { createRateLimit } from "@/lib/rate-limit";

/*
  [Buy this one] -> a DeSpell handoff link.

  This only asks DeSpell's public connector for a link; it signs nothing and
  moves nothing. Whoever opens the link sees a card in DeSpell, quoted for
  their own wallet, and nothing happens until they sign there.

  Server Functions can be called by a direct POST, so nothing from the form
  is trusted beyond picking a row:
    - the chain and address must be a row the current measured screen of the
      picked stock shows with an enabled Buy; a disabled or unknown row is
      refused here too;
    - the amount is not a field: it is the amount the list was ranked for;
    - at most BUY_LINKS_PER_MINUTE links per minute leave this process;
    - DeSpell's answer must match the request and point at DeSpell itself
      (prepareWrapperBuy).
*/

// A "use server" file may only export async functions, so the cap lives in cmc-env.
const takeBuySlot = createRateLimit(BUY_LINKS_PER_MINUTE, 60_000);

export type BuyLinkState =
  | { status: "idle" }
  | {
      status: "ready";
      url: string;
      expiresAt: string;
      payAmount: string;
      paySymbol: string;
      receiveSymbol: string;
      chainId: number;
      host: string;
    }
  | { status: "error"; message: string };

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CANNOT_BUY: BuyLinkState = { status: "error", message: "This wrapper cannot be bought here." };
const LIST_CHANGED = "The list changed. Reload the page.";

export async function prepareBuyLink(_prev: BuyLinkState, form: FormData): Promise<BuyLinkState> {
  // A call can arrive on any path (Next forwards it to this action), so the closed track refuses here too.
  if (!isOpen("cmc")) notFound();
  const chainId = Number(form.get("chainId"));
  const tokenAddress = String(form.get("tokenAddress") ?? "");
  if (!Number.isInteger(chainId) || !USDC[chainId] || !ADDRESS_RE.test(tokenAddress)) return CANNOT_BUY;
  // The stock the row was listed for (the picker's symbol); without one, the default stock.
  const stockField = form.get("stock");
  const stock = typeof stockField === "string" && stockField !== "" ? stockField : undefined;

  const measured = await getWrapperScreen(stock);
  if (measured.kind !== "screen") return { status: "error", message: "Buying is not available right now." };
  if (stock !== undefined && stock !== measured.screen.asset.symbol) return { status: "error", message: LIST_CHANGED };
  const row = measured.screen.rows.find((r) => r.chainId === chainId && r.address.toLowerCase() === tokenAddress.toLowerCase());
  if (!row || row.buy.kind !== "enabled") return CANNOT_BUY;

  // Counted only for requests that would really reach DeSpell.
  if (!takeBuySlot()) return { status: "error", message: "Many buy links were asked for just now. Try again in a minute." };

  try {
    const link = await prepareWrapperBuy(createDespellConnector({ url: measured.target.url }), {
      chainId: row.chainId,
      tokenAddress: row.address,
      amount: String(CMC_SPEND_USD),
    });
    return {
      status: "ready",
      url: link.url,
      expiresAt: link.expiresAt,
      payAmount: link.amount,
      paySymbol: link.pay.symbol,
      receiveSymbol: row.symbol,
      chainId: link.chainId,
      host: measured.target.host,
    };
  } catch (err) {
    const known = err instanceof DespellConnectorError;
    console.error("cmc buy link failed", known ? err.message : err);
    return {
      status: "error",
      message: known && /refused/.test(err.message) ? "DeSpell refused this trade. Try another wrapper." : "DeSpell did not answer. Try again in a moment.",
    };
  }
}

/*
  [Buy] -> a LI.FI quote for the buyer's own wallet, signed on this page.

  The buy card on /cmc asks for this quote when it opens and when the buyer
  picks another amount. Like the link action above, nothing from the call is
  trusted beyond picking a row and an amount:
    - the row must be one the current measured screen of the picked stock
      ranks (it has a route);
    - the amount must be one of BUY_AMOUNTS_USD, and is converted here;
    - LI.FI's answer must be the trade asked for (cmc/src/buy-quote.ts:
      same chain, USDC in, this token out, this sender and receiver, LI.FI's
      Diamond as the only contract, no native value, one route-wide minimum);
    - the least it promises, valued at CoinMarketCap's reference price for
      the stock, may be at most MAX_MIN_SHORT_PCT below the spend;
    - at most BUY_QUOTES_PER_MINUTE quotes per minute leave this process,
      and without a LI.FI key at most BUY_QUOTES_KEYLESS per two hours;
    - each quote is also taken from the LI.FI budget the ranking measures
      with (reserveLifiQuotes), so together they stay under LI.FI's limit;
    - a quote is taken from all of these only when it fits in all of them,
      so one that is refused uses up none.
  The LI.FI key, when set, stays on the server.
*/

const quoteSlots = createQuoteBudget(BUY_QUOTES_PER_MINUTE, 60_000);
const keylessQuoteSlots = createQuoteBudget(BUY_QUOTES_KEYLESS, KEYLESS_WINDOW_MS);

export type BuyQuoteState =
  | {
      status: "ready";
      quote: BuyQuote;
      /** CoinMarketCap's reference price for the stock, as the ranking used it. */
      referencePriceUsd: number;
      /** The quote's minimum, valued at the reference price. */
      minValueUsd: number;
      spendUsd: number;
    }
  | { status: "error"; message: string };

export type BuyQuoteInput = {
  /** The stock the list was measured for (its CMC symbol). */
  stock?: string;
  chainId: number;
  tokenAddress: string;
  amountUsd: number;
  account: string;
};

export async function quoteWrapperBuy(input: BuyQuoteInput): Promise<BuyQuoteState> {
  if (!isOpen("cmc")) notFound();
  const { chainId, tokenAddress, amountUsd, account, stock } = input ?? ({} as BuyQuoteInput);
  const chain = typeof chainId === "number" ? buyChain(chainId) : null;
  if (!chain || typeof tokenAddress !== "string" || !ADDRESS_RE.test(tokenAddress)) return { status: "error", message: "This wrapper cannot be bought here." };
  // strict: a mixed-case address must carry a valid checksum (an all-lowercase one has none to check).
  if (typeof account !== "string" || !ADDRESS_RE.test(account) || !isAddress(account, { strict: true })) return { status: "error", message: "Connect a wallet first." };
  if (!isBuyAmount(amountUsd)) return { status: "error", message: "Pick one of the amounts on the card." };

  if (stock !== undefined && typeof stock !== "string") return { status: "error", message: LIST_CHANGED };
  const measured = await getWrapperScreen(stock);
  if (measured.kind !== "screen") return { status: "error", message: "Buying is not available right now." };
  const screen = measured.screen;
  if (stock !== undefined && stock !== screen.asset.symbol) return { status: "error", message: LIST_CHANGED };
  const row = screen.rows.find((r) => r.chainId === chainId && r.address.toLowerCase() === tokenAddress.toLowerCase());
  if (!row) return { status: "error", message: "This wrapper cannot be bought here." };
  // The quote is checked against this screen's price: an old kept one is too far from the stock's price now.
  if (measured.stale && !(Date.now() - Date.parse(screen.quotedAt) <= MAX_STALE_SCREEN_MS)) {
    return {
      status: "error",
      message: `${screen.asset.symbol} was last measured over ${MAX_STALE_SCREEN_MS / 60_000} minutes ago, too long to check a quote against its price. Try again once it is measured again, or use the DeSpell link.`,
    };
  }

  const lifiKey = lifiApiKey();
  // This action's own limits are only looked at here; the shared budget is taken only when it has room (take is
  // all or nothing), and the own limits after it. So a quote refused by any of them uses up none of the others.
  if (!quoteSlots.fits(1)) return { status: "error", message: "Many quotes were asked for just now. Try again in a minute." };
  if (!lifiKey && !keylessQuoteSlots.fits(1)) {
    return { status: "error", message: "Quotes are paused: this server has used its share of LI.FI's free limit. Try again later, or use the DeSpell link." };
  }
  if (!reserveLifiQuotes(1)) return { status: "error", message: "Quotes are paused: this server has used its LI.FI quotes for now. Try again later, or use the DeSpell link." };
  quoteSlots.take(1);
  if (!lifiKey) keylessQuoteSlots.take(1);

  try {
    const quote = await createLifiBuyQuoter(lifiKey ? { apiKey: lifiKey } : {})({
      chainId: chain.id,
      tokenAddress: getAddress(row.address),
      amount: parseUnits(String(amountUsd), chain.usdc.decimals).toString(),
      account: getAddress(account),
    });
    const minTokens = Number(formatUnits(BigInt(quote.receive.minAmount), quote.receive.decimals));
    const short = minShortFraction(minTokens, screen.referencePriceUsd, amountUsd);
    if (!(short * 100 <= MAX_MIN_SHORT_PCT)) {
      const worth = (minTokens * screen.referencePriceUsd).toFixed(2);
      return {
        status: "error",
        message: `LI.FI's route only guarantees $${worth} of the stock for ${amountUsd} USDC at CoinMarketCap's price (${(short * 100).toFixed(1)}% less; the card stops above ${MAX_MIN_SHORT_PCT}%). Fixed fees weigh more on small amounts: try a larger amount or another wrapper.`,
      };
    }
    return { status: "ready", quote, referencePriceUsd: screen.referencePriceUsd, minValueUsd: minTokens * screen.referencePriceUsd, spendUsd: amountUsd };
  } catch (err) {
    console.error("cmc buy quote failed", err instanceof Error ? err.message : err);
    if (err instanceof NoRouteError) return { status: "error", message: "LI.FI has no route for this amount right now. Try another amount or wrapper." };
    if (err instanceof BuyQuoteMismatchError) return { status: "error", message: "LI.FI's answer did not match this buy, so it was not shown. Try again." };
    return { status: "error", message: "LI.FI did not answer. Try again in a moment." };
  }
}
