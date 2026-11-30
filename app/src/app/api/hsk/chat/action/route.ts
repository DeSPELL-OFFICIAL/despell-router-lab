import { callerAddress, chatModelConfig, createChatGate } from "@/lib/hsk-chat/guard";
import { runTool } from "@/lib/hsk-chat/runner";
import { CARD_ACTIONS } from "@/lib/hsk-chat/types";

/*
  The cards' own steps: the payment card's hsp_prepare, hsp_finalize,
  hsp_submit and hsp_status, and the swap card's swap_card refresh (a quote
  older than 30 seconds is built and simulated again before sending). The
  cards call them, never the model, through the same tool runner the chat
  uses, so they see the same flow. Only these five names pass.
*/

// Same function settings as /api/hsk/chat and /api/hsk/tools, so the platform can run them together: the
// commitments and payment flows live in one server instance's memory (see README, "The HSK chat").
export const maxDuration = 60;

const take = createChatGate();
const LIMITS = { perAddressPerMinute: 60, globalPerMinute: 600 };
// swap_card also counts against the shared measuring counter inside runTool; this keeps one address from using it all.
const takeMeasuring = createChatGate();
const MEASURING = { perAddressPerMinute: 6, globalPerMinute: 30 };
const MAX_BODY_BYTES = 64 * 1024;

export async function POST(req: Request) {
  // Closed with the chat: no model, no cards, so nothing here either.
  if (chatModelConfig().kind === "off") return Response.json({ ok: false, error: "llm_not_configured", message: "LLM not configured" }, { status: 503 });
  if (!take(callerAddress(req.headers), LIMITS)) return Response.json({ ok: false, error: "rate_limited", message: "Too many requests just now." }, { status: 429 });
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return Response.json({ ok: false, error: "too_large", message: "The request body is too large." }, { status: 413 });
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return Response.json({ ok: false, error: "too_large", message: "The request body is too large." }, { status: 413 });
  let body: { action?: unknown; args?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "bad_request", message: "Malformed request." }, { status: 400 });
  }
  const action = typeof body.action === "string" && [...CARD_ACTIONS, "swap_card"].includes(body.action) ? body.action : null;
  const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : null;
  if (!action || !args) return Response.json({ ok: false, error: "bad_request", message: "Unknown payment step." }, { status: 400 });
  if (action === "swap_card" && !takeMeasuring(callerAddress(req.headers), MEASURING)) {
    return Response.json({ ok: false, error: "rate_limited", message: "Too many requests just now." }, { status: 429 });
  }
  return Response.json(await runTool(action, args));
}
