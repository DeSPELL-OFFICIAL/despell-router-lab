import { createRateLimit } from "@/lib/rate-limit";

/*
  One counter for the HSK tools that fetch vendor quotes and run simulations,
  shared by every way in: /api/hsk/tools, the /hsk chat's model tools and the
  chat cards' actions. Each such call costs several outside requests (LI.FI,
  KyberSwap, OpenOcean, Base RPC), so together they get one budget per server
  process: MEASURING_PER_MINUTE calls a minute. Per process only; on
  serverless each instance has its own.
*/

export const MEASURING_TOOLS: ReadonlySet<string> = new Set(["seller_commitment", "verify_best_execution", "verdict", "swap_card"]);
export const MEASURING_PER_MINUTE = 30;

const take = createRateLimit(MEASURING_PER_MINUTE, 60_000);

/** True when `tool` is not a measuring tool, or when the shared counter still has room (and counts it). */
export function takeMeasuringCall(tool: string): boolean {
  return MEASURING_TOOLS.has(tool) ? take() : true;
}
