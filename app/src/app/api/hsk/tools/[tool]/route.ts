import { runHskTool } from "@/lib/hsk/tools";
import { MEASURING_TOOLS, takeMeasuringCall } from "@/lib/hsk/measuring-limit";
import { callerAddress, createChatGate } from "@/lib/hsk-chat/guard";
import { createRateLimit } from "@/lib/rate-limit";

/*
  POST /api/hsk/tools/<tool> with the tool's JSON arguments (hsk/README.md, Tool API).
  Tool answers, refusals included, are 200 with { ok, ... }: they are data for
  the chat model and the cards. The HTTP status is an error only when the
  request itself is wrong (unknown tool, bad JSON, too large, too many calls).
*/

export const maxDuration = 60;

const CHAT_TOOLS = new Set(["seller_offers", "hsp_pay", "verify_best_execution", "verdict", "next_seller", "settle_and_record", "swap_card"]);
const CARD_ACTIONS = new Set(["hsp_prepare", "hsp_finalize", "hsp_submit", "hsp_status"]);
// The signed state a call carries (hsk/README.md, "State") is up to about 25 KB.
const MAX_BODY_CHARS = 128 * 1024;
// Measuring tools share one counter with the /hsk chat and its cards (lib/hsk/measuring-limit.ts).
const takeOther = createRateLimit(120, 60_000);
const takePerAddress = createChatGate();
const takeRequest = createChatGate();
const REQUESTS_PER_ADDRESS = { perAddressPerMinute: 120, globalPerMinute: 100_000 };
const MEASURING_PER_ADDRESS = { perAddressPerMinute: 6, globalPerMinute: 1_000 };

function refuse(status: number, error: string, message: string) {
  return Response.json({ ok: false, error, message }, { status });
}

export async function POST(request: Request, { params }: { params: Promise<{ tool: string }> }) {
  const { tool } = await params;
  if (!CHAT_TOOLS.has(tool) && !CARD_ACTIONS.has(tool)) return refuse(404, "unknown_tool", "There is no such tool.");
  // Before the body is read: every request counts against this caller's request limit, and a declared size over the
  // limit is refused unread.
  if (!takeRequest(callerAddress(request.headers), REQUESTS_PER_ADDRESS)) return refuse(429, "rate_limited", "Too many calls right now. Try again in a minute.");
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_CHARS * 4) return refuse(413, "too_large", "The request body is too large.");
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
  // Counted only for a well-formed request. A measuring tool first passes this caller's own share, then the counter
  // it shares with the /hsk chat and its cards, so one caller cannot use up the chat's checks.
  const allowed = MEASURING_TOOLS.has(tool)
    ? takePerAddress(callerAddress(request.headers), MEASURING_PER_ADDRESS) && takeMeasuringCall(tool, "public")
    : takeOther();
  if (!allowed) return refuse(429, "rate_limited", "Too many calls right now. Try again in a minute.");
  return Response.json(await runHskTool(tool, args), { headers: { "cache-control": "no-store" } });
}
