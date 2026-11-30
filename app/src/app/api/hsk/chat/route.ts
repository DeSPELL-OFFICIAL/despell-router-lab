import { handleCardAction } from "@/lib/hsk-chat/card-action";
import { handleChat } from "@/lib/hsk-chat/chat-server";
import { callerAddress, chatLimits, chatModelConfig, createBudget, createChatGate } from "@/lib/hsk-chat/guard";
import { makeChatModel } from "@/lib/hsk-chat/model";
import { runTool } from "@/lib/hsk-chat/runner";

/*
  The /hsk chat, and its cards' own steps (?card=1, card-action.ts) on the same route so both reach the server
  instance that holds the conversation's commitments and payments. Closed without an LLM configured; small
  per-minute, length and daily budget limits (guard.ts).
*/

export const maxDuration = 60;

const take = createChatGate();
const budget = createBudget();
const MAX_BODY_BYTES = 256 * 1024;
const tooLarge = () => Response.json({ error: "too_large", message: "This conversation is too long. Start a new one." }, { status: 413 });

export async function POST(req: Request) {
  const config = chatModelConfig();
  if (config.kind === "off") return Response.json({ ok: false, error: "llm_not_configured", message: "LLM not configured" }, { status: 503 });
  if (new URL(req.url).searchParams.has("card")) return handleCardAction(req);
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
  return handleChat(body, {
    model: makeChatModel(config),
    runTool,
    limits,
    abortSignal: req.signal,
    reserve: config.kind === "llm" ? (estimate) => budget.reserve(estimate, limits) : undefined,
  });
}
