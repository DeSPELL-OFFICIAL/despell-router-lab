import { DEFAULT_DESPELL_MCP_URL } from "@despell-lab/cmc";

/*
  Server-only settings for the /cmc demo: import this from Server Components
  and Server Functions only, never from a "use client" file. Values come from the environment
  (Vercel or an untracked env file); none are in the repository.

    CMC_PRO_API_KEY  CoinMarketCap Pro API key. Without it the page says so.
    LIFI_API_KEY     Optional LI.FI key: the keyless quote limit is 75 per two hours.
    DESPELL_MCP_URL  DeSpell's connector. Defaults to the production app,
                     so a link opened and signed there buys the real token.
*/

/** Every wrapper is compared for this much USDC, and every buy link spends this much. */
export const CMC_SPEND_USD = 100;
/** How many stocks, by tokenized market cap, the picker looks at. */
export const CMC_STOCK_CANDIDATES = 30;
/**
 * LI.FI quotes the /cmc ranking may ask for per server process. LI.FI's own
 * limits are 75 per two hours without a key and 100 per minute with one; these
 * leave a little of each for anything else on the server that asks LI.FI.
 */
export const LIFI_QUOTE_BUDGET = {
  keyless: { limit: 70, windowMs: 2 * 60 * 60_000 },
  withKey: { limit: 80, windowMs: 60_000 },
} as const;
/**
 * Most measurements of stocks other than the default one (the stock /cmc opens with) one server process starts per
 * day. A measurement costs CoinMarketCap 2 credits (RWA quotes and cryptocurrency info), so these spend at most 384
 * credits a day, and the stock list 3 an hour (72 a day). CoinMarketCap's free Basic plan has 15,000 credits a month,
 * about 480 a day (pricing page, read 2026-12-08); the hackathon key's plan is not documented, so this assumes Basic.
 * 192 is 8 an hour, counted per day because credits are counted per month: a busy hour may use more.
 *
 * The default stock is measured outside this cap, as often as its cache lets it, so the page itself always goes on:
 * at most 24 credits an hour while its ranking is complete (once in 5 minutes), 120 while a DeSpell check keeps
 * failing (once a minute). Viewed all day, it alone can spend 576 a day, more than Basic's daily share.
 * Without any cap, cycling through the 28 listed stocks could spend 672 credits an hour.
 */
export const CMC_MEASURES_PER_DAY = 192;
/** Most DeSpell buy links one server process asks for per minute. */
export const BUY_LINKS_PER_MINUTE = 20;

export function cmcApiKey(): string | null {
  return process.env.CMC_PRO_API_KEY?.trim() || null;
}

export function lifiApiKey(): string | null {
  return process.env.LIFI_API_KEY?.trim() || null;
}

export type ConnectorTarget = { ok: true; url: string; host: string; production: boolean } | { ok: false; error: string };

/**
 * A malformed DESPELL_MCP_URL is reported, never replaced by the default:
 * silently falling back to production would turn a test setup into real buys.
 */
export function despellConnectorTarget(): ConnectorTarget {
  const raw = process.env.DESPELL_MCP_URL?.trim() || DEFAULT_DESPELL_MCP_URL;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: "DESPELL_MCP_URL is not a URL." };
  }
  if (u.protocol !== "https:") return { ok: false, error: "DESPELL_MCP_URL must be an https URL." };
  return { ok: true, url: u.toString(), host: u.host, production: u.host === new URL(DEFAULT_DESPELL_MCP_URL).host };
}
