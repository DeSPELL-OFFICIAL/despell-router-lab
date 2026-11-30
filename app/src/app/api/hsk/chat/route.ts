import { handleChat } from "@/lib/hsk-chat/chat-server";
import { callerAddress, chatLimits, chatModelConfig, createBudget, createChatGate } from "@/lib/hsk-chat/guard";
import { makeChatModel } from "@/lib/hsk-chat/model";
import { runTool } from "@/lib/hsk-chat/runner";

/* The /hsk chat. Closed without an LLM configured; small per-minute, length and daily budget limits (guard.ts). */

export const maxDuration = 60;

const take = createChatGate();
const budget = createBudget();
const MAX_BODY_BYTES = 256 * 1024;
const tooLarge = () => Response.json({ error: "too_large", message: "This conversation is too long. Start a new one." }, { status: 413 });

export async function POST(req: Request) {
  const config = chatModelConfig();
  if (config.kind === "off") return Response.json({ error: "llm_not_configured", message: "LLM not configured" }, { status: 503 });
  const limits = chatLimits();
  if (!take(callerAddress(req.headers), limits)) {
    return Response.json({ error: "rate_limited", message: "Too many messages just now. Try again in a minute." }, { status: 429 });
  }
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return tooLarge();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: "bad_request", message: "The chat request is malformed." }, { status: 400 });
  }
  // Reserve a generous estimate before streaming: every step may resend the whole body (about 4 characters a token).
  // Settled to the real use when the model finishes, so the size only matters for parallel and aborted requests.
  const steps = 4;
  const settle = config.kind === "llm" ? budget.reserve({ inputTokens: steps * (text.length / 4 + 2_000), outputTokens: steps * 400 }, limits) : () => {};
  if (!settle) {
    return Response.json({ error: "budget_spent", message: "Today's demo budget for the model is used up. Try again tomorrow (UTC)." }, { status: 503 });
  }
  const res = await handleChat(body, { model: makeChatModel(config), runTool, limits, onUsage: settle });
  // Refused before the model ran: release the reservation.
  if (res.status !== 200) settle({});
  return res;
}
