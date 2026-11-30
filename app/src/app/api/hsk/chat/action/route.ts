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

const take = createChatGate();
const LIMITS = { perAddressPerMinute: 60, globalPerMinute: 600 };
// swap_card fetches vendor quotes and simulates: the same small budget as the tools' own measuring calls.
const takeMeasuring = createChatGate();
const MEASURING = { perAddressPerMinute: 6, globalPerMinute: 30 };

export async function POST(req: Request) {
  // Closed with the chat: no model, no cards, so nothing here either.
  if (chatModelConfig().kind === "off") return Response.json({ ok: false, error: "llm_not_configured", message: "LLM not configured" }, { status: 503 });
  if (!take(callerAddress(req.headers), LIMITS)) return Response.json({ ok: false, error: "rate_limited", message: "Too many requests just now." }, { status: 429 });
  let body: { action?: unknown; args?: unknown };
  try {
    body = (await req.json()) as typeof body;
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
