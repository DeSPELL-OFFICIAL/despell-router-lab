import { callerAddress, createBudget, createChatGate } from "@/lib/hsk-chat/guard";
import { makeChatModel } from "@/lib/hsk-chat/model";
import { PLATFORM, REHEARSAL } from "@/lib/reactive/deployment";
import { chainReads } from "@/lib/reactive-chat/chain";
import { reactiveLimits, reactiveModelConfig } from "@/lib/reactive-chat/config";
import { scriptedModel } from "@/lib/reactive-chat/scripted";
import { handleReactiveChat } from "@/lib/reactive-chat/server";
import type { ChainReads } from "@/lib/reactive-chat/tools";
import { createWaitClock } from "@/lib/reactive-chat/wait";

/*
  The /reactive chat. The /hsk chat's model setting and limits (config.ts), with its own counters: this gate and
  this budget are not the /hsk chat's, and the budget is a part of its daily one. Closed without a model.
*/

export const maxDuration = 60;

const take = createChatGate();
const wait = createWaitClock();
const budget = createBudget();
const MAX_BODY_BYTES = 256 * 1024;
const tooLarge = () => Response.json({ error: "too_large", message: "This conversation is too long. Start a new one." }, { status: 413 });
const reads: ChainReads | null = PLATFORM ? chainReads(PLATFORM) : null;
const none: ChainReads = {
  board: () => Promise.reject(new Error("not deployed")),
  params: () => Promise.reject(new Error("not deployed")),
  owner: () => Promise.reject(new Error("not deployed")),
  trace: () => Promise.reject(new Error("not deployed")),
  tx: () => Promise.reject(new Error("not deployed")),
};

export async function POST(req: Request) {
  const config = reactiveModelConfig();
  if (config.kind === "off") return Response.json({ ok: false, error: "llm_not_configured", message: "LLM not configured" }, { status: 503 });
  const limits = reactiveLimits();
  const caller = callerAddress(req.headers);
  if (!take(caller, limits)) {
    const seconds = wait.secondsLeft(caller, limits.perAddressPerMinute);
    return Response.json({ error: "rate_limited", message: `Too many messages just now. Try again in ${seconds} s.`, retryAfter: seconds }, { status: 429, headers: { "retry-after": String(seconds) } });
  }
  wait.took(caller, limits.perAddressPerMinute);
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
  return handleReactiveChat(body, {
    model: config.kind === "stub" ? scriptedModel() : makeChatModel(config),
    limits,
    tools: { platform: PLATFORM, rehearsal: REHEARSAL, reads: reads ?? none },
    abortSignal: req.signal,
    reserve: config.kind === "llm" ? (estimate) => budget.reserve(estimate, limits) : undefined,
  });
}

/** Whether the chat is open, for the page: no model, no chat. */
export function GET() {
  const config = reactiveModelConfig();
  return Response.json({ open: config.kind !== "off", scripted: config.kind === "stub" });
}
