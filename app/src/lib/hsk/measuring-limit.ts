import { createRateLimit } from "@/lib/rate-limit";

/*
  One counter for the HSK tools that fetch vendor quotes and run simulations,
  shared by every way in: /api/hsk/tools, the /hsk chat's model tools and the
  chat cards' actions. Each such call costs several outside requests (LI.FI,
  KyberSwap, OpenOcean, Base RPC), so together they get one budget per server
  process: MEASURING_PER_MINUTE calls a minute, of which the public route may
  use PUBLIC_MEASURING_PER_MINUTE. Per process only; on serverless each
  instance has its own.
*/

export const MEASURING_TOOLS: ReadonlySet<string> = new Set(["seller_offers", "next_seller", "verify_best_execution", "verdict", "swap_card"]);
export const MEASURING_PER_MINUTE = 30;
/** The public /api/hsk/tools may use at most this many of them, so it can never empty the /hsk chat's share. */
export const PUBLIC_MEASURING_PER_MINUTE = 10;

const take = createRateLimit(MEASURING_PER_MINUTE, 60_000);
const takePublic = createRateLimit(PUBLIC_MEASURING_PER_MINUTE, 60_000);

/**
 * True when `tool` is not a measuring tool, or when there is room (and the call is counted). A call from the public
 * route ("public") must also fit the public share; the chat and its cards ("chat") use whatever is left.
 */
export function takeMeasuringCall(tool: string, source: "chat" | "public" = "chat"): boolean {
  if (!MEASURING_TOOLS.has(tool)) return true;
  if (source === "public" && !takePublic()) return false;
  return take();
}
