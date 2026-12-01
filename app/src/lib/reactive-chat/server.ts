import { createUIMessageStream, createUIMessageStreamResponse, generateText, isStepCount, tool, type LanguageModel, type ModelMessage, type ToolSet, type UIMessage } from "ai";
import { z } from "zod";
import type { ChatLimits } from "@/lib/hsk-chat/guard";
import { notRead } from "./claims";
import { SCRIPTED_HELP } from "./scripted";
import { isWant, ownerTool, poolsTool, swapTool, whyPoolTool, whyTxTool, type Card, type ToolContext, type ToolName, type ToolResult } from "./tools";

/*
  POST /api/reactive/chat, without the Next.js wrapper so tests can run it.

  The model reads the person's words and calls the tools; the tools read the
  chain and answer in our sentences. The model's answer is checked before it
  is sent (claims.ts): a number, hash, time or state that is not in what the
  tools read replaces it with the tools' own sentences. The answer comes whole, not word by word, so nothing unchecked is
  ever on screen. With the answer go what the tools read (data-reads) and the
  card they named (data-card); the page builds every transaction itself.
*/

export const SYSTEM = [
  "You are the chat of DeSpell's Reactive platform on Base Sepolia, a testnet. Pools on one Uniswap v4 hook are watched by a Reactive",
  "contract on Reactive Lasna: when a pool's fee changes, PoolGuard marks it on Base Sepolia, quotes leave it out, and GuardedSwap refuses",
  "it inside the transaction. A marked pool opens again only by passing a test that anyone may send. Marks only tighten.",
  "A person can: swap test USDC for ETH (the swap card), open their own pool and take it through its path (open, add liquidity, pass the",
  "test, raise the fee, Reactive marks it, a swap is refused, set the fee back, pass the test again), or ask why a pool is marked or why a",
  "swap was cancelled.",
  "Rules: reply in the person's language, in at most four short sentences. Use a tool for every question about pools, quotes, a pool's",
  "path or a transaction, and say only what its sentences say. Every number, name, hash and second you write must be copied exactly from",
  "the tool's sentences; never compute, round, convert or estimate one. Say a time in seconds only where a tool gave it. If a tool's",
  "answer says simulated, say so. You never sign or send anything: the person signs on the card below your answer, in their own wallet.",
  "Never name the tools. If a request is outside this platform, say in one sentence what you can do here.",
].join(" ");

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/u;
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/u;

const partSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
  z.object({ type: z.literal("step-start") }).passthrough(),
  z.object({ type: z.enum(["data-reads", "data-card"]) }).passthrough(),
]);
const messageSchema = z.object({ id: z.string().max(100), role: z.enum(["user", "assistant"]), parts: z.array(partSchema).max(20) }).passthrough();
const bodySchema = z.object({
  messages: z.array(z.unknown()).min(1),
  account: z.string().regex(HEX_ADDRESS).optional(),
  recentTx: z.string().regex(HEX_HASH).optional(),
});

export type Reads = { results: ToolResult[]; replaced: boolean };
export type ReactiveUIMessage = UIMessage<never, { reads: Reads; card: Card }>;

export type ChatDeps = {
  model: LanguageModel;
  limits: ChatLimits;
  /** Where the tools read: the platform, the rehearsal's line and the reads. */
  tools: Omit<ToolContext, "account" | "recentTx">;
  reserve?: (estimate: { inputTokens: number; outputTokens: number }) => ((usage: { inputTokens?: number; outputTokens?: number }) => void) | null;
  abortSignal?: AbortSignal;
  /** How long the model may take in all, ms. */
  timeoutMs?: number;
};

const MAX_STEPS = 3;
const MAX_OUTPUT_TOKENS = 400;
const ADDED_BYTES = 6_000;
export const TIMEOUT_MS = 40_000;
/** First words of every answer on a fork: the marks there are written by a script, not by Reactive. */
export const SIMULATED = "Simulated (local fork).";
/** When the model spoke of the chain without reading it. */
export const UNREAD_LINE = "Nothing was read from the chain for that, so there is no answer to give.";
export const SLOW_LINE = "The model did not answer just now. Please send it again.";

const jsonError = (status: number, error: string, message: string) => Response.json({ error, message }, { status });

export function buildTools(ctx: ToolContext, ran: ToolResult[]): ToolSet {
  const seen = ({ output }: { output: unknown }) => {
    const r = output as ToolResult;
    return { type: "json" as const, value: { ok: r.ok, simulated: r.simulated, say: r.say, ...(r.card ? { cardShown: r.card.kind } : {}) } };
  };
  const keep = (p: Promise<ToolResult>) => p.then((r) => (ran.push(r), r));
  return {
    pools: tool({
      description: "Read every pool on the watched hook: its state (Open, Narrowed, ...), fee and what it pays for an amount of USDC, and the best open pool.",
      inputSchema: z.object({ amountUsdc: z.string().max(20).optional().describe("USDC amount as a decimal string; 10 when not given") }),
      execute: (input) => keep(poolsTool(ctx, input)),
      toModelOutput: seen,
    }),
    swap_card: tool({
      description: "For a swap of test USDC to ETH: read the quote and the pools left out, and show the swap card for the person to sign.",
      inputSchema: z.object({ amountUsdc: z.string().max(20).describe("USDC amount as a decimal string"), buyToken: z.string().max(10).optional().describe("ETH") }),
      execute: (input) => keep(swapTool(ctx, input)),
      toModelOutput: seen,
    }),
    my_pool: tool({
      description:
        "The person's own pool: read where it is on its path and show the card with the next step. want: open (open a pool), liquidity (add liquidity), raise (raise the fee), restore (set the fee back), test (can it open again?), where (anything else).",
      inputSchema: z.object({ want: z.enum(["open", "liquidity", "raise", "restore", "test", "where"]) }),
      execute: (input) => keep(ownerTool(ctx, { want: isWant(input.want) ? input.want : "where" })),
      toModelOutput: seen,
    }),
    why_pool: tool({
      description: "Why a pool is marked or not swapped through: its mark, the change behind it and how long the mark took, read from the chain.",
      inputSchema: z.object({ pool: z.string().max(70).optional().describe('"Pool A", "B", or a pool id; leave out for the person\'s own or the newest marked pool') }),
      execute: (input) => keep(whyPoolTool(ctx, input)),
      toModelOutput: seen,
    }),
    why_tx: tool({
      description: "Why a transaction was cancelled or whether it went through, replayed on the chain. Leave hash out for the newest one sent from a card in this chat.",
      inputSchema: z.object({ hash: z.string().max(70).optional() }),
      execute: (input) => keep(whyTxTool(ctx, input)),
      toModelOutput: seen,
    }),
  };
}

const textOf = (m: z.infer<typeof messageSchema>) => m.parts.map((p) => (p.type === "text" ? (p as { text: string }).text : "")).join("\n").trim();

/** The tools' own sentences, for when the model's answer cannot be used. */
export function fallbackText(results: readonly ToolResult[]): string {
  const say = results.flatMap((r) => r.say);
  return say.length > 0 ? say.join(" ") : SLOW_LINE;
}

/** The words sent: the model's if they pass the check, else the tools'. On a fork they always start by saying it is simulated. */
export function finalText(modelText: string, results: readonly ToolResult[], rehearsal: boolean): { text: string; replaced: boolean } {
  const clean = modelText.trim();
  const bad = clean === "" || notRead(clean, results).length > 0;
  // With nothing read there is nothing to show in its place but what the chat can do.
  let text = !bad ? clean : clean !== "" && results.length === 0 ? `${UNREAD_LINE} ${SCRIPTED_HELP}` : fallbackText(results);
  if (rehearsal && !text.startsWith(SIMULATED)) text = `${SIMULATED} ${text}`;
  return { text, replaced: bad && clean !== "" };
}

export async function handleReactiveChat(body: unknown, deps: ChatDeps): Promise<Response> {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return jsonError(400, "bad_request", "The chat request is malformed.");
  if (parsed.data.messages.length > deps.limits.maxMessages) return jsonError(413, "conversation_too_long", "This conversation is at its length limit. Start a new one.");
  const messages: z.infer<typeof messageSchema>[] = [];
  for (const m of parsed.data.messages) {
    const v = messageSchema.safeParse(m);
    if (!v.success) return jsonError(400, "bad_messages", "The chat messages are malformed.");
    if (v.data.role === "user" && v.data.parts.some((p) => p.type !== "text")) return jsonError(400, "bad_messages", "The chat messages are malformed.");
    messages.push(v.data);
  }
  const last = messages[messages.length - 1];
  if (last.role !== "user") return jsonError(400, "bad_messages", "The chat messages are malformed.");
  let total = 0;
  for (const m of messages) {
    const chars = textOf(m).length;
    if (m.role === "user" && chars > deps.limits.maxInputChars) return jsonError(413, "message_too_long", `Keep a message under ${deps.limits.maxInputChars} characters.`);
    total += chars;
  }
  if (total > deps.limits.maxTotalChars) return jsonError(413, "conversation_too_long", "This conversation is at its length limit. Start a new one.");

  // Only words go to the model: earlier reads are not trusted from the page, and the chain is read again.
  const modelMessages: ModelMessage[] = messages.flatMap((m): ModelMessage[] => {
    const text = textOf(m);
    return text ? [{ role: m.role, content: text }] : [];
  });
  const sentBytes = new TextEncoder().encode(JSON.stringify(modelMessages)).length;
  const perStep = { inputTokens: sentBytes + MAX_STEPS * (MAX_OUTPUT_TOKENS + 2_048) + ADDED_BYTES, outputTokens: MAX_OUTPUT_TOKENS };
  const settle = deps.reserve ? deps.reserve({ inputTokens: perStep.inputTokens * MAX_STEPS, outputTokens: perStep.outputTokens * MAX_STEPS }) : () => {};
  if (!settle) return jsonError(503, "budget_spent", "Today's budget for the model is used up. Use the buttons below, or try again tomorrow (UTC).");

  const ran: ToolResult[] = [];
  const ctx: ToolContext = { ...deps.tools, account: (parsed.data.account as `0x${string}` | undefined) ?? null, recentTx: (parsed.data.recentTx as `0x${string}` | undefined) ?? null };
  const tools = buildTools(ctx, ran);
  let modelText = "";
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS);
  try {
    const result = await generateText({
      model: deps.model,
      maxRetries: 0,
      instructions: SYSTEM,
      messages: modelMessages,
      tools,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      stopWhen: isStepCount(MAX_STEPS),
      // After a tool has answered, the model only words it.
      prepareStep: ({ steps }) => (steps.some((s) => s.toolResults.length > 0) ? { activeTools: [] as ToolName[] } : {}),
      abortSignal: deps.abortSignal ? AbortSignal.any([deps.abortSignal, timeout]) : timeout,
    });
    modelText = result.text;
    settle({ inputTokens: result.totalUsage.inputTokens, outputTokens: result.totalUsage.outputTokens });
  } catch {
    // Failed or too slow: the reservation stands, and the tools' sentences (if any ran) are the answer.
  }

  const { text, replaced } = finalText(modelText, ran, deps.tools.rehearsal !== null);
  const card = ran.findLast((r) => r.card)?.card;
  const stream = createUIMessageStream<ReactiveUIMessage>({
    execute: ({ writer }) => {
      if (ran.length > 0) writer.write({ type: "data-reads", data: { results: ran, replaced } });
      writer.write({ type: "text-start", id: "t" });
      writer.write({ type: "text-delta", id: "t", delta: text });
      writer.write({ type: "text-end", id: "t" });
      if (card) writer.write({ type: "data-card", data: card });
    },
  });
  return createUIMessageStreamResponse({ stream });
}
