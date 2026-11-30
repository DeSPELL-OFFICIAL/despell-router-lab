import { runHskTool } from "@/lib/hsk/tools";
import { createRateLimit } from "@/lib/rate-limit";

/*
  POST /api/hsk/tools/<tool> with the tool's JSON arguments (hsk/README.md, Tool API).
  Tool answers, refusals included, are 200 with { ok, ... }: they are data for
  the chat model and the cards. The HTTP status is an error only when the
  request itself is wrong (unknown tool, bad JSON, too large, too many calls).
*/

export const maxDuration = 60;

const CHAT_TOOLS = new Set(["seller_commitment", "hsp_pay", "verify_best_execution", "verdict", "settle_and_record", "swap_card"]);
const CARD_ACTIONS = new Set(["hsp_prepare", "hsp_finalize", "hsp_submit", "hsp_status"]);
/** Tools that fetch vendor quotes and run simulations: each costs several outside calls. */
const MEASURING = new Set(["seller_commitment", "verify_best_execution", "verdict", "swap_card"]);

const MAX_BODY_CHARS = 64 * 1024;
const takeMeasuring = createRateLimit(30, 60_000);
const takeOther = createRateLimit(120, 60_000);

function refuse(status: number, error: string, message: string) {
  return Response.json({ ok: false, error, message }, { status });
}

export async function POST(request: Request, { params }: { params: Promise<{ tool: string }> }) {
  const { tool } = await params;
  if (!CHAT_TOOLS.has(tool) && !CARD_ACTIONS.has(tool)) return refuse(404, "unknown_tool", "There is no such tool.");
  if (!(MEASURING.has(tool) ? takeMeasuring() : takeOther())) return refuse(429, "rate_limited", "Too many calls right now. Try again in a minute.");
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) return refuse(413, "too_large", "The request body is too large.");
  let args: unknown = {};
  if (text.trim().length > 0) {
    try {
      args = JSON.parse(text);
    } catch {
      return refuse(400, "invalid_json", "The request body is not JSON.");
    }
  }
  return Response.json(await runHskTool(tool, args), { headers: { "cache-control": "no-store" } });
}
