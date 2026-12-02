import { createUIMessageStream, createUIMessageStreamResponse, generateText, isStepCount, tool, type StopCondition, type LanguageModel, type ModelMessage, type ToolSet, type UIMessage } from "ai";
import { z } from "zod";
import type { ChatLimits } from "@/lib/hsk-chat/guard";
import { generalProblems } from "./general";
import { EXPLAIN, HELP, topicOf, type Topic } from "./explain";
import { askOf, asksHow, namedTx, planFor, swapAsked, type Intent } from "./intent";
import { compose, langOf, words, type Lang, type Words } from "./reply";
import { amountOf, ASK_SWAP, buysEth, isWant, no, NOT_READ, ownerTool, poolsTool, swapTool, whyPoolTool, whyTxTool, type Card, type ToolContext, type ToolName, type ToolResult } from "./tools";

/*
  POST /api/reactive/chat, without the Next.js wrapper so tests can run it.

  The model reads the person's words and picks the tools; the tools read the
  chain. When a tool has read, the answer is the tools' own, written on the
  server from the values read (reply.ts): what was found, why, and the next
  step, in Korean or English as the person wrote. The model is not asked to
  word it, so no state, outcome, number or time in such an answer comes from
  the model. When the model picked no tool, the server reads what the
  person's words ask for itself (intent.ts); when it failed or was too slow,
  only a swap the words plainly ask for is still quoted. The model's words are the answer
  only to a question of how the platform works, for which it is given no
  tools: a general answer, checked against the question before it is shown
  (general.ts), and marked on the page as not read from the chain. When it
  does not pass, or does not come, the server's own explanation of what was
  asked about is the answer (explain.ts), with the check's reasons. Each tool has its time and the model its
  own, so an answer always comes, and it comes whole. With the answer go what
  the tools read (data-reads), or the mark of a general answer
  (data-general), and the card the tools named (data-card); the page builds
  every transaction itself.
*/

export const SYSTEM = [
  "You are the chat of DeSpell's Reactive platform on Base Sepolia, a testnet. Pools on one Uniswap v4 hook are watched by a Reactive",
  "contract on Reactive Lasna: when a pool's fee changes, PoolGuard marks it on Base Sepolia, quotes leave it out, and GuardedSwap refuses",
  "it inside the transaction. A marked pool opens again only by passing a test that anyone may send. Marks only tighten.",
  "A person can: swap test USDC for ETH (the swap card), open their own pool and take it through its path (open, add liquidity, pass the",
  "test, raise the fee, Reactive marks it, a swap is refused, set the fee back, pass the test again), or ask why a pool is marked or why a",
  "swap was cancelled.",
  "Call a tool for every question about pools, quotes, a swap, the person's pool or a transaction, and write nothing else: the server",
  "answers from what the tool read. Several tools may be called at once when the question needs them.",
  "Only when no tool fits, answer yourself: in Korean if the person writes Korean, otherwise in English, in at most three short sentences,",
  "about how the platform works or what you can do. Then never write a number, an address, a hash, a pool's name, a link, a time or a",
  "speed, and never say what state a pool is in or how a swap went: you have read nothing. Speak of the platform in the present tense and",
  "name what was asked about; say nothing of the person (no \"you\", no \"your\"), of a wallet, of signing or of a button to press.",
  "You never sign or send anything.",
  "If a request is outside this platform, say in one sentence what you can do here.",
].join(" ");

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/u;
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/u;

const partSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
  z.object({ type: z.literal("step-start") }).passthrough(),
  z.object({ type: z.enum(["data-reads", "data-general", "data-card"]) }).passthrough(),
]);
const messageSchema = z.object({ id: z.string().max(100), role: z.enum(["user", "assistant"]), parts: z.array(partSchema).max(20) }).passthrough();
const bodySchema = z.object({
  messages: z.array(z.unknown()).min(1),
  account: z.string().regex(HEX_ADDRESS).optional(),
  recentTx: z.string().regex(HEX_HASH).optional(),
});

/** What the tools read, and who picked them: the model, or the server from the person's words when the model picked none. */
export type Reads = { results: ToolResult[]; picked: "model" | "server" };
/**
  A general answer: no tool read the chain for it. `replaced`: the model's words are not shown, and the server's line is;
  `reasons`: why the check turned them away (codes, not the words); `explained`: the server's explanation shown instead.
*/
export type General = { replaced: boolean; reasons?: string[]; explained?: Topic };
export type ReactiveUIMessage = UIMessage<never, { reads: Reads; general: General; card: Card }>;

export type ChatDeps = {
  model: LanguageModel;
  limits: ChatLimits;
  /** Where the tools read: the platform, the rehearsal's line and the reads. */
  tools: Omit<ToolContext, "account" | "recentTx">;
  reserve?: (estimate: { inputTokens: number; outputTokens: number }) => ((usage: { inputTokens?: number; outputTokens?: number }) => void) | null;
  abortSignal?: AbortSignal;
  /** How long the model may take in all, ms. */
  timeoutMs?: number;
  /** How long one tool may read, ms. */
  toolTimeoutMs?: number;
};

const MAX_STEPS = 3;
const MAX_OUTPUT_TOKENS = 400;
const ADDED_BYTES = 6_000;
export const TIMEOUT_MS = 40_000;
/** One tool's reads: a public node that hangs costs this, then the tool says the chain did not answer. */
export const TOOL_TIMEOUT_MS = 12_000;
/** First words of every answer on a fork: the marks there are written by a script, not by Reactive. */
export const SIMULATED = { en: "Simulated (local fork).", ko: "Simulated(로컬 포크)." } as const;
export const SLOW_LINE = words("The model did not answer just now. Please send it again.", "모델이 방금 답하지 않았어요. 다시 보내 주세요.");
/** What the chat can do: the answer when the model's own words cannot be shown. */
export { HELP };

const jsonError = (status: number, error: string, message: string) => Response.json({ error, message }, { status });

/** `said`: the person's words now. A swap card is shown only for the amount they plainly name, whoever picked the tool. */
export function buildTools(ctx: ToolContext, ran: ToolResult[], said: string, toolMs = TOOL_TIMEOUT_MS): ToolSet {
  const named = swapAsked(said);
  const seen = ({ output }: { output: unknown }) => {
    const r = output as ToolResult;
    return { type: "json" as const, value: { ok: r.ok, simulated: r.simulated, say: r.say, ...(r.card ? { cardShown: r.card.kind } : {}) } };
  };
  // The SDK waits for a tool however long it reads, so each one races its own time.
  const keep = (name: ToolName, run: () => Promise<ToolResult>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => resolve(no(name, ctx, NOT_READ)), toolMs);
    });
    const read = run().catch(() => no(name, ctx, NOT_READ));
    return Promise.race([read, late]).then((r) => {
      clearTimeout(timer);
      ran.push(r);
      return r;
    });
  };
  let cardTaken = false;
  return {
    pools: tool({
      description: "Read every pool on the watched hook: its state (Open, Narrowed, ...), fee and what it pays for an amount of USDC, and the best open pool.",
      inputSchema: z.object({ amountUsdc: z.string().max(20).optional().describe("USDC amount as a decimal string; 10 when not given") }),
      execute: (input) => keep("pools", () => poolsTool(ctx, input)),
      toModelOutput: seen,
    }),
    swap_card: tool({
      description: "For a swap of test USDC to ETH: read the quote and the pools left out, and show the swap card for the person to sign.",
      inputSchema: z.object({ amountUsdc: z.string().max(20).describe("USDC amount as a decimal string"), buyToken: z.string().max(10).optional().describe("ETH") }),
      // One swap card in one answer: the first asked for, so the words and the card name the same amount.
      execute: async (input) => {
        if (cardTaken) return no("swap_card", ctx, words("One swap card at a time.", "스왑 카드는 한 번에 하나예요."));
        cardTaken = true;
        const plain = named !== null && amountOf(input.amountUsdc) === amountOf(named);
        return keep("swap_card", async () => (buysEth(input.buyToken) && !plain ? no("swap_card", ctx, ASK_SWAP) : swapTool(ctx, input)));
      },
      toModelOutput: seen,
    }),
    my_pool: tool({
      description:
        "The person's own pool: read where it is on its path and show the card with the next step. want: open (open a pool), liquidity (add liquidity), raise (raise the fee), restore (set the fee back), test (can it open again?), where (anything else).",
      inputSchema: z.object({ want: z.enum(["open", "liquidity", "raise", "restore", "test", "where"]) }),
      execute: (input) => keep("my_pool", () => ownerTool(ctx, { want: isWant(input.want) ? input.want : "where" })),
      toModelOutput: seen,
    }),
    why_pool: tool({
      description: "Why a pool is marked or not swapped through: its mark, the change behind it and how long the mark took, read from the chain.",
      inputSchema: z.object({ pool: z.string().max(70).optional().describe('"Pool A", "B", or a pool id; leave out for the person\'s own or the newest marked pool') }),
      execute: (input) => keep("why_pool", () => whyPoolTool(ctx, input)),
      toModelOutput: seen,
    }),
    why_tx: tool({
      description: "Why a transaction was cancelled or whether it went through, replayed on the chain. Leave hash out for the newest one sent from a card in this chat.",
      inputSchema: z.object({ hash: z.string().max(70).optional() }),
      // A transaction the person names is the one read, not one the model leaves out or puts in its place; when they name
      // none, the newest one from a card in this chat is read before any the model names.
      execute: (input) => keep("why_tx", () => whyTxTool(ctx, { hash: namedTx(said) ?? (ctx.recentTx ? undefined : input.hash?.toLowerCase()) })),
      toModelOutput: seen,
    }),
  };
}

const textOf = (m: z.infer<typeof messageSchema>) => m.parts.map((p) => (p.type === "text" ? (p as { text: string }).text : "")).join("\n").trim();

/**
  The words sent. When a tool ran: the tools' answer, written on the server (reply.ts), whatever the model said. With no tool: the
  model's words if they pass as a general answer to `question`, or else what the chat can do, or the explanation of `explain`
  when it is a question of how the platform works; with `line`, that line instead. On a fork they always start by saying it is simulated.
*/
export function finalText(
  modelText: string,
  results: readonly ToolResult[],
  rehearsal: boolean,
  lang: Lang,
  line: Words | null = null,
  question?: string,
  explain?: Topic,
): { text: string; general: General | null } {
  let text: string;
  let general: General | null = null;
  if (results.length > 0) {
    text = compose(results, lang);
  } else {
    const clean = modelText.trim();
    if (line) {
      text = line[lang];
      general = { replaced: clean !== line.en && clean !== line.ko };
    } else if (clean === "") {
      text = explain ? EXPLAIN[explain][lang] : SLOW_LINE[lang];
      if (explain) general = { replaced: true, reasons: ["no-answer"], explained: explain };
    } else if (clean === HELP.en || clean === HELP.ko) {
      // What the chat can do, in the person's language.
      text = HELP[lang];
      general = { replaced: false };
    } else {
      const reasons = generalProblems(clean, question);
      if (reasons.length === 0) {
        text = clean;
        general = { replaced: false };
      } else {
        text = (explain ? EXPLAIN[explain] : HELP)[lang];
        general = { replaced: true, reasons, ...(explain ? { explained: explain } : {}) };
      }
    }
  }
  const sim = SIMULATED[lang];
  if (rehearsal && !text.startsWith(sim)) text = `${sim} ${text}`;
  return { text, general };
}

/** The loop stops once a step has run a tool: the server answers from it, and the model is not asked again. */
const toolRan: StopCondition<ToolSet> = ({ steps }) => steps.some((s) => s.toolResults.length > 0);

/** The tool the person's words ask for, run by the server: the model answered and picked none. */
async function runAsked(tools: ToolSet, ask: Intent): Promise<void> {
  await tools[ask.tool].execute?.(ask.input, { toolCallId: "server", messages: [], context: undefined });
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
  const tools = buildTools(ctx, ran, textOf(last), deps.toolTimeoutMs);
  // A question of how the platform works is not one of any state: the model is given no tool for it.
  const how = asksHow(textOf(last));
  let modelText = "";
  let line: Words | null = null;
  let picked: Reads["picked"] = "model";
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS);
  try {
    const asked = generateText({
      model: deps.model,
      maxRetries: 0,
      instructions: SYSTEM,
      messages: modelMessages,
      tools,
      ...(how ? { toolChoice: "none" as const, activeTools: [] } : {}),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      stopWhen: [toolRan, isStepCount(MAX_STEPS)],
      abortSignal: deps.abortSignal ? AbortSignal.any([deps.abortSignal, timeout]) : timeout,
    });
    asked.catch(() => {});
    // The model's time bounds the answer whatever the SDK still waits on.
    const late = new Promise<never>((_, reject) => {
      if (timeout.aborted) reject(timeout.reason);
      timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
    });
    const result = await Promise.race([asked, late]);
    modelText = result.text;
    settle({ inputTokens: result.totalUsage.inputTokens, outputTokens: result.totalUsage.outputTokens });
    if (ran.length === 0) {
      const plan = planFor(textOf(last), ctx.recentTx !== null);
      if (plan === "short") line = ASK_SWAP;
      else if (plan === "help") line = HELP;
      else if (plan !== "words") {
        picked = "server";
        await runAsked(tools, plan);
      }
    }
  } catch {
    // Failed or too slow: the reservation stands, and the tools' sentences (if any ran) are the answer.
  }
  // No answer from the model and nothing read: a swap the words plainly ask for is still quoted, by the server, for that
  // amount. Any other ask waits for the model, and a person who has left is not read for.
  if (ran.length === 0 && line === null && !deps.abortSignal?.aborted) {
    const plain = askOf(textOf(last));
    if (plain !== null && plain !== "short" && plain.tool === "swap_card") {
      picked = "server";
      await runAsked(tools, plain);
    }
  }

  // What had come back by now: a tool that answers later is not in this answer.
  const done = [...ran];
  const { text, general } = finalText(modelText, done, deps.tools.rehearsal !== null, langOf(textOf(last)), line, textOf(last), how ? topicOf(textOf(last)) : undefined);
  const card = done.findLast((r) => r.card)?.card;
  const stream = createUIMessageStream<ReactiveUIMessage>({
    execute: ({ writer }) => {
      if (done.length > 0) writer.write({ type: "data-reads", data: { results: done, picked } });
      if (general) writer.write({ type: "data-general", data: general });
      writer.write({ type: "text-start", id: "t" });
      writer.write({ type: "text-delta", id: "t", delta: text });
      writer.write({ type: "text-end", id: "t" });
      if (card) writer.write({ type: "data-card", data: card });
    },
  });
  return createUIMessageStreamResponse({ stream });
}
