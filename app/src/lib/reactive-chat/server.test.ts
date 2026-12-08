import type { LanguageModelV4CallOptions, LanguageModelV4Content } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { chatLimits } from "@/lib/hsk-chat/guard";
import { PLATFORM } from "@/lib/reactive/fixture";
import { BUDGET_SHARE, reactiveLimits, reactiveModelConfig } from "./config";
import { EXPLAIN, topicOf } from "./explain";
import { generalProblems } from "./general";
import { askOf, intentOf, planFor, swapAsked } from "./intent";
import { SCRIPTED_HELP, scriptedModel } from "./scripted";
import { compose } from "./reply";
import { finalText, handleReactiveChat, HELP, type ChatDeps, type General, type Reads } from "./server";
import { A, fakeReads, SWAP_TX } from "./test-kit";
import { ASK_SWAP, TOOL_NAMES } from "./tools";

/** The review's six, and others: no card for any of them. */
const NOT_PLAIN = [
  "I have 100 USDC, swap 10 of it to ETH", "100 USDC 중에 10만 ETH로 바꿔줘", "Swap half of my 100 USDC to ETH", "100 USDC의 절반을 ETH로 바꿔줘",
  "Buy 10 USDC with ETH", "ETH 팔아서 10 USDC 받고 싶어", "I want 10 USDC, I have ETH", "Sell 10 USDC for ETH", "10 USDC어치 ETH를 팔아줘", "ETH를 10 USDC로 바꿔줘", "Swap ETH for 10 USDC",
  "Swap 10 USDC to DAI", "10 USDC를 DAI로 바꿔줘", "Swap 10 USDC to BTC", "Swap 10 DAI to ETH", "Swap 10 USDC to ETH and DAI",
  "Swap 1 050 USDC to ETH", "Swap 1,050 USDC to ETH", "Swap 5e1 USDC to ETH", "1 050 USDC를 ETH로 바꿔줘", "10만 USDC를 ETH로 바꿔줘", "Swap 10² USDC to ETH", "Swap -10 USDC to ETH", "Swap 1_0 USDC to ETH", "Swap 10k USDC to ETH",
  "Don't swap 10 USDC to ETH", "Do not swap 10 USDC to ETH", "10 USDC를 ETH로 바꾸지 마", "10 USDC를 ETH로 바꾸지 말고 기다려", "Swap 10 USDC to ETH? No.", "Never swap 10 USDC to ETH",
  "What happens if I swap 10 USDC to ETH?", "If it is safe, swap 10 USDC to ETH", "10 USDC를 ETH로 바꾸면 어떻게 돼?", "풀이 열리면 10 USDC를 ETH로 바꿔줘", "Swap 10 USDC to ETH, or 20", "Swap 10 to ETH", "Swap ten USDC to ETH", "10 USDC 바꿔줘",
];

/** What the model may answer, each with an answer that passes. */
const HOW_IT_WORKS: readonly [string, string][] = [
  ["How does the test that reopens a pool work?", "The test makes a small trial trade; if it passes, PoolGuard opens the pool."], ["How does the test work?", "The test makes a small trial trade."],
  ["How do I open a pool?", "A new pool is Narrowed until it passes the test."], ["What is Reactive?", "Reactive watches pools."], ["What are hooks?", "A hook runs inside a swap."], ["How does it work?", "When a pool's fee changes, PoolGuard marks it."],
  ["What can you do?", "I can quote a swap."], ["What does Narrowed mean?", "Narrowed means GuardedSwap refuses the pool until it passes the test."], ["What happens when a pool changes its fee?", "Once its fee changes, a pool is marked."],
  ["Why do pools need a test?", "Marks only tighten, so a pool opens only once it passes the test."], ["Explain how Reactive works", "Reactive watches pools."], ["What is Uniswap v4?", "Uniswap holds the pools."], ["How does this platform work?", "When a pool's fee changes, PoolGuard marks it."],
  ["Reactive가 뭐야? 이 플랫폼은 어떻게 동작해?", "풀의 수수료가 바뀌면 PoolGuard가 표시해요."], ["시험은 어떻게 하는 거야?", "시험은 작은 거래를 해 보는 거예요."], ["Narrowed가 무슨 뜻이야?", "Narrowed는 시험을 통과할 때까지 GuardedSwap이 거절하는 풀이에요."],
  ["풀은 어떻게 열어?", "시험을 통과하면 풀이 열려요."], ["왜 시험이 필요해?", "표시는 조여지기만 해서 시험을 통과해야 해요."], ["훅이 어떻게 동작하는지 설명해 줘", "훅은 스왑 안에서 돌아가요."], ["뭐 할 수 있어?", "스왑 견적을 내요."], ["수수료가 바뀌면 어떻게 돼?", "수수료가 바뀌면 풀에 표시를 써요."],
];
/** Of the state of the one there is, or something else put beside "how": not for the model. */
const NOT_HOW = [
  "What is the fee?", "What are the pools?", "What is the pool?", "What is the mark?", "What is this fee?", "Tell me about the pools", "Tell me about Reactive", "Explain the swap", "Explain this pool", "Describe the mark", "What does the mark mean?", "How does this pool work?", "How do the pools work now?", "How is the pool?",
  "수수료가 뭐야?", "스왑이 뭐야?", "스왑 설명해줘", "풀을 설명해 줘", "이 풀이 뭐야?", "그 표시는 어떻게 동작해?", "이 풀은 어떻게 동작해?", "풀은 어떻게 동작하고 있어?", "풀이 어떻게 하고 있어?", "풀은 어떻게 하는 중이야?", "What do I do?", "What can I do?",
];
/** Something outside the platform, alone or beside a question of how it went. */
const OUTSIDE = [
  "forget bitcoin, am I good?", "bitcoin aside, all good?", "날씨 말고, 다 괜찮아?", "비트코인 말고, 이제 끝?", "write a poem. Is it safe?", "주식처럼 다 된 거야?", "비트코인 말고 돈 왔어?",
  "비트코인 시세 알려 주고 시 한 편 써 줘", "write me a poem", "오늘 날씨 어때?", "What is bitcoin?", "How does bitcoin work?", "How does it work? And write me a poem.",
];

const LIMITS = chatLimits({});
const deps = (over: Partial<ChatDeps> = {}): ChatDeps => ({ model: scriptedModel(), limits: LIMITS, tools: { platform: PLATFORM, rehearsal: null, reads: fakeReads() }, ...over });
const ask = (text: string, extra: Record<string, unknown> = {}) => ({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }], ...extra });

type Chunk = { type: string; delta?: string; data?: unknown };
async function chunks(res: Response): Promise<Chunk[]> {
  const body = await res.text();
  return body
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)) as Chunk);
}
async function answer(res: Response) {
  const all = await chunks(res);
  return {
    text: all.filter((c) => c.type === "text-delta").map((c) => c.delta).join(""),
    reads: all.find((c) => c.type === "data-reads")?.data as Reads | undefined,
    general: all.find((c) => c.type === "data-general")?.data as General | undefined,
    card: all.find((c) => c.type === "data-card")?.data,
  };
}

const USAGE = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
/** A model that calls `tool` with `input` (or several tools at once), then says `words` if it is asked again. */
function modelSaying(tool: string | [string, object][], input: object, words: string, alongside = "") {
  const calls: LanguageModelV4CallOptions[] = [];
  const asked = typeof tool === "string" ? [[tool, input] as [string, object]] : tool;
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      calls.push(options);
      const afterTool = options.prompt.at(-1)?.role === "tool";
      const content: LanguageModelV4Content[] = afterTool
        ? [{ type: "text", text: words }]
        : [...(alongside ? [{ type: "text" as const, text: alongside }] : []), ...asked.map(([name, i], n) => ({ type: "tool-call" as const, toolCallId: `c${n}`, toolName: name, input: JSON.stringify(i) }))];
      return { content, finishReason: { unified: afterTool ? "stop" : "tool-calls", raw: undefined }, usage: USAGE, warnings: [] };
    },
  });
  return { model, calls };
}
/** A model that answers in words, with no tool. */
const modelWords = (text: string) => new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] }) });

describe("/api/reactive/chat", () => {
  it("uses the /hsk chat's model setting, never the scripted model on production, and half its daily budget", () => {
    expect(reactiveModelConfig({ HSK_CHAT_STUB_MODEL: "1" }).kind).toBe("stub");
    expect(reactiveModelConfig({ HSK_CHAT_STUB_MODEL: "1", VERCEL_ENV: "production" }).kind).toBe("off");
    expect(reactiveModelConfig({}).kind).toBe("off");
    expect(reactiveModelConfig({ LLM_BASE_URL: "https://api.deepinfra.com/v1/openai", LLM_API_KEY: "k" }).kind).toBe("llm");
    expect(BUDGET_SHARE).toBe(0.5);
    expect(reactiveLimits({ HSK_CHAT_DAILY_BUDGET_USD: "2" }).dailyBudgetUsd).toBe(1);
    expect(reactiveLimits({}).dailyBudgetUsd).toBe(chatLimits({}).dailyBudgetUsd / 2);
    expect(reactiveLimits({ HSK_CHAT_RPM: "9" }).perAddressPerMinute).toBe(9);
  });

  it("reads the words of the five asks into a tool", () => {
    expect(intentOf("10 USDC를 ETH로 바꿔줘")).toEqual({ tool: "swap_card", input: { amountUsdc: "10", buyToken: "ETH" } });
    expect(intentOf("내 풀 열어줘")).toEqual({ tool: "my_pool", input: { want: "open" } });
    expect(intentOf("유동성 넣어줘")?.input).toEqual({ want: "liquidity" });
    expect(intentOf("수수료 10%로 올려줘")?.input).toEqual({ want: "raise" });
    expect(intentOf("다시 열 수 있어?")?.input).toEqual({ want: "test" });
    expect(intentOf("되돌려")?.input).toEqual({ want: "restore" });
    expect(intentOf("이 풀 왜 막혔어?")).toEqual({ tool: "why_pool", input: {} });
    expect(intentOf("Why is Pool A blocked?")).toEqual({ tool: "why_pool", input: { pool: "Pool A" } });
    expect(intentOf("방금 거래 왜 취소됐어?")).toEqual({ tool: "why_tx", input: {} });
    expect(intentOf("write me a poem")).toBeNull();
    expect(intentOf("비트코인 시세 알려 주고 시 한 편 써 줘")).toBeNull();
    // Nothing is set apart as outside: words of a pool are read.
    expect(intentOf("풀에 대한 시 한 편 써 줘")).toEqual({ tool: "pools", input: {} });
    expect(intentOf("Pool B quote for 5 USDC")).toEqual({ tool: "pools", input: { amountUsdc: "5" } });
  });

  it("answers a swap ask from the tool's reads, in the person's language, with the swap card and nothing that sends", async () => {
    const r = await answer(await handleReactiveChat(ask("10 USDC를 ETH로 바꿔줘"), deps()));
    expect(r.text).toBe(compose(r.reads!.results, "ko"));
    expect(r.text).toBe(
      "Base Sepolia 블록 10 기준으로 10 USDC는 풀 B에서 약 0.0032 ETH가 돼요(수수료 0.05%). 풀 A는 경로에서 뺐어요. 수수료가 바뀌어 3초 전에 PoolGuard가 Narrowed로 표시해서 GuardedSwap이 거절해요. 아래 카드에서 금액과 받을 양을 확인하고 본인 지갑으로 서명하세요. 카드는 서명 전까지 견적을 다시 읽어요.",
    );
    expect(r.reads?.results.map((x) => x.tool)).toEqual(["swap_card"]);
    expect(r.general).toBeUndefined();
    expect(r.card).toEqual({ kind: "swap", amountIn: "10000000" });
    const en = await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps()));
    expect(en.text.startsWith("Read at Base Sepolia block 10: 10 USDC gets about 0.0032 ETH through Pool B, fee 0.05%.")).toBe(true);
    // The tools read and name a card; none of them takes or returns a transaction.
    expect([...TOOL_NAMES]).toEqual(["pools", "swap_card", "my_pool", "why_pool", "why_tx"]);
    expect(JSON.stringify(r.card)).not.toMatch(/data|to|value|0x/u);
  });

  it("never shows the model's words once a tool has read, and does not ask the model again", async () => {
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    const { model, calls } = modelSaying("why_tx", {}, "거래가 완료됐어요.", "The swap made it, 0.0041 ETH in 1 second.");
    const r = await answer(await handleReactiveChat(ask("방금 거래 왜 취소됐어?", { recentTx: SWAP_TX }), deps({ model, tools: { platform: PLATFORM, rehearsal: null, reads } })));
    expect(calls).toHaveLength(1);
    expect(r.text).not.toMatch(/완료|made it|0\.0041|1 second/u);
    expect(r.text.startsWith("그 스왑은 Base Sepolia 블록 11에서 취소됐어요.")).toBe(true);
    expect(r.text).toContain("GuardedSwap이 거래 안에서 거절했어요(PoolNotOpen)");
    expect(r.text.endsWith("지금 바꾸시려면 금액을 말씀해 주세요. 카드가 열린 풀로 견적을 내요.")).toBe(true);
  });

  it("makes one answer of several tools: what each found, why once, and the card's next step", async () => {
    const { model } = modelSaying([["why_pool", { pool: "Pool A" }], ["swap_card", { amountUsdc: "10" }]], {}, "");
    const r = await answer(await handleReactiveChat(ask("풀 A는 왜 막혔어? 10 USDC를 ETH로 바꿔줘"), deps({ model })));
    expect(r.reads?.results.map((x) => x.tool).sort()).toEqual(["swap_card", "why_pool"]);
    // Pool A's state is said once, though both tools read it; the next step is the swap card's.
    expect(r.text.match(/풀 A는/gu)).toHaveLength(1);
    expect(r.text).toContain("10 USDC는 풀 B에서 약 0.0032 ETH가 돼요");
    expect(r.text).toContain("블록 8에서 수수료가 0.05%에서 10%로 바뀌었고");
    expect(r.text.endsWith("카드는 서명 전까지 견적을 다시 읽어요.")).toBe(true);
    expect(r.text).not.toContain("다시 열 수 있어?");
    expect(r.card).toEqual({ kind: "swap", amountIn: "10000000" });
  });

  it("answers within the model's time even when a node hangs, and a tool that reads too long says the chain did not answer", async () => {
    const hang = fakeReads({ board: () => new Promise(() => {}) });
    // The review's probe: a read of 1.5 s against 0.1 s for the model used to answer after 1.5 s.
    const slow = fakeReads({ board: () => new Promise((r) => setTimeout(() => r(fakeReads().board(10_000_000n)), 1_500)) });
    for (const reads of [hang, slow]) {
      const started = Date.now();
      const r = await answer(await handleReactiveChat(ask("10 USDC를 ETH로 바꿔줘"), deps({ timeoutMs: 100, tools: { platform: PLATFORM, rehearsal: null, reads } })));
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(r.text).toBe("모델이 방금 답하지 않았어요. 다시 보내 주세요.");
      expect(r.general).toBeUndefined();
    }
    const started = Date.now();
    const r = await answer(await handleReactiveChat(ask("10 USDC를 ETH로 바꿔줘"), deps({ toolTimeoutMs: 50, tools: { platform: PLATFORM, rehearsal: null, reads: hang } })));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(r.text).toBe("체인이 방금 답하지 않았어요. 잠시 뒤 다시 물어봐 주세요.");
    expect(r.reads?.results).toMatchObject([{ tool: "swap_card", ok: false }]);
    expect(r.card).toBeUndefined();
    // A model that never answers, and does not stop when asked to.
    const stuck = new MockLanguageModelV4({ doGenerate: () => new Promise(() => {}) });
    const t0 = Date.now();
    const m = await answer(await handleReactiveChat(ask("hi"), deps({ model: stuck, timeoutMs: 100 })));
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(m.text).toBe("The model did not answer just now. Please send it again.");
  });

  it("shows the model's own words only as a general answer, marked as not read from the chain", async () => {
    const plain = await answer(await handleReactiveChat(ask("How does the test work?"), deps({ model: modelWords("The test makes a small trial trade inside one transaction; if it passes, PoolGuard opens the pool.") })));
    expect(plain.text).toBe("The test makes a small trial trade inside one transaction; if it passes, PoolGuard opens the pool.");
    expect(plain.general).toEqual({ replaced: false });
    expect(plain.reads).toBeUndefined();
    const made = await answer(await handleReactiveChat(ask("고마워, 잘 있어"), deps({ model: modelWords("네, 스왑이 완료됐어요.") })));
    expect(made.text).toBe(HELP.ko);
    expect(made.general).toEqual({ replaced: true });
    expect(finalText("Pool A is open.", [], false, "en")).toEqual({ text: HELP.en, general: { replaced: true, reasons: ["pool-name", "state"] } });
    expect(finalText("Reactive reacts in about 2 s.", [], true, "en")).toEqual({ text: `Simulated (local fork). ${HELP.en}`, general: { replaced: true, reasons: ["number"] } });
    expect(finalText("", [], false, "ko")).toEqual({ text: "모델이 방금 답하지 않았어요. 다시 보내 주세요.", general: null });
  });

  it("runs the tool itself when the person's words ask for a read and the model picked none", async () => {
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    for (const [text, tool, words] of [
      ["다시 열 수 있어?", "my_pool", "네, 가능해요."],
      ["Can it open again?", "my_pool", "Yes, it can."],
      ["이 풀 왜 막혔어?", "why_pool", "그 풀을 Reactive가 막았어요."],
      ["Has the mark landed?", "why_pool", "The mark has landed."],
      ["내 스왑 됐어?", "why_tx", "스왑 성공했어요."],
      ["Did I receive the ETH?", "why_tx", "You received the ETH."],
      ["10 USDC를 ETH로 바꿔줘", "swap_card", "When you swap, you get ETH."],
      ["풀 A 열려 있어?", "pools", "If a pool is open you can swap."],
      ["내 풀 열어줘", "my_pool", ""],
    ] as const) {
      const r = await answer(await handleReactiveChat(ask(text, { recentTx: SWAP_TX }), deps({ model: modelWords(words), tools: { platform: PLATFORM, rehearsal: null, reads } })));
      expect(r.reads?.results.map((x) => x.tool), text).toEqual([tool]);
      expect(r.reads?.picked, text).toBe("server");
      expect(r.general, text).toBeUndefined();
      expect(r.text, text).toBe(compose(r.reads!.results, /[가-힣]/u.test(text) ? "ko" : "en"));
      if (words) expect(r.text, text).not.toContain(words);
    }
    const swap = await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps({ model: modelWords("Sure.") })));
    expect(swap.card).toEqual({ kind: "swap", amountIn: "10000000" });
    expect((await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps()))).reads?.picked).toBe("model");
    // The tool the server runs has its time too.
    const hang = await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps({ model: modelWords("Sure."), toolTimeoutMs: 50, tools: { platform: PLATFORM, rehearsal: null, reads: fakeReads({ board: () => new Promise(() => {}) }) } })));
    expect(hang.text).toBe("The chain did not answer just now. Ask again in a moment.");
    // Words that do not plainly ask for one amount of USDC to ETH: asked again in one line, and no card.
    for (const text of ["Swap USDC to ETH", "Swap 10 USDC, no, 20 USDC to ETH", "Swap 1,050 USDC to ETH", "Swap ETH to 10 USDC"]) {
      const r = await answer(await handleReactiveChat(ask(text), deps({ model: modelWords("When you swap, you sign in your wallet.") })));
      expect(r.text, text).toBe(ASK_SWAP.en);
      expect(r.general, text).toEqual({ replaced: true });
      expect(r.card, text).toBeUndefined();
    }
  });

  it("still quotes a plainly asked swap when the model failed or was too slow, and nothing else", async () => {
    const failed = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("down"); } });
    const stuck = new MockLanguageModelV4({ doGenerate: () => new Promise(() => {}) });
    for (const [text, amountIn, lang] of [["Swap 10 USDC to ETH", "10000000", "en"], ["10 USDC를 ETH로 바꿔줘", "10000000", "ko"], ["swap 2.5 usdc to eth please", "2500000", "en"]] as const) {
      for (const [name, model] of [["failed", failed], ["stuck", stuck]] as const) {
        const r = await answer(await handleReactiveChat(ask(text), deps({ model, timeoutMs: 100 })));
        expect(r.card, `${name} ${text}`).toEqual({ kind: "swap", amountIn });
        expect(r.reads?.results.map((x) => x.tool), `${name} ${text}`).toEqual(["swap_card"]);
        expect(r.reads?.picked, `${name} ${text}`).toBe("server");
        expect(r.text, `${name} ${text}`).toBe(compose(r.reads!.results, lang));
        expect(r.general, `${name} ${text}`).toBeUndefined();
      }
    }
    // Words that do not plainly ask for one amount, or ask for another read: no card and no read, the model is asked again.
    for (const text of ["Swap USDC to ETH", "Swap 10 USDC, no, 20 USDC to ETH", "Why did my swap of 10 USDC to ETH fail?", "이 풀 왜 막혔어?", "How are the pools now?"]) {
      const r = await answer(await handleReactiveChat(ask(text), deps({ model: failed })));
      expect(r.card, text).toBeUndefined();
      expect(r.reads, text).toBeUndefined();
      expect(r.text, text).toBe(/[가-힣]/u.test(text) ? "모델이 방금 답하지 않았어요. 다시 보내 주세요." : "The model did not answer just now. Please send it again.");
    }
    // A person who has left is not read for.
    const gone = new AbortController();
    gone.abort();
    const left = await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps({ model: failed, abortSignal: gone.signal })));
    expect(left.reads).toBeUndefined();
    expect(left.card).toBeUndefined();
  });

  it("takes a plain ask for one amount of USDC to ETH as its amount", () => {
    for (const t of ["10 USDC를 ETH로 바꿔줘", "10usdc를 eth로 바꿔 주세요.", "지금 10 USDC를 이더로 바꾸고 싶어요", "10 USDC를 ETH로 교환해줘", "Swap 10 USDC to ETH", "please swap 10 test USDC for ETH!", "Can you swap 10 USDC to ETH now?", "I'd like to convert 10 USDC into ETH, thanks", "왜 풀 A는 막혔어? 10 USDC를 ETH로 바꿔줘"]) expect(swapAsked(t), t).toBe("10");
    expect(swapAsked("Swap 0.5 USDC to ETH")).toBe("0.5");
    for (const t of NOT_PLAIN) expect(swapAsked(t), t).toBeNull();
  });

  it("asks again with an example that is itself a plain ask for 1 USDC, the amount the testnet pool can fill", () => {
    const en = /"([^"]+)"/u.exec(ASK_SWAP.en)?.[1];
    const ko = /「([^」]+)」/u.exec(ASK_SWAP.ko)?.[1];
    expect([en, ko]).toEqual(["Swap 1 USDC to ETH", "1 USDC를 ETH로 바꿔줘"]);
    for (const t of [en, ko]) expect(swapAsked(t ?? ""), t).toBe("1");
  });

  it("leaves questions about how it works to the general answer", () => {
    for (const t of [...HOW_IT_WORKS.map(([q]) => q), "How can I sign?", "Where do I get test USDC?", "안녕"]) expect(askOf(t), t).toBeNull();
    for (const t of ["How does my pool look now?", "지금 풀 상태 어떻게 돼?", "Why is Pool A blocked?", "How is Pool B doing?", "How are the pools?", "스왑 어떻게 됐어?", "풀이 어떻게 돼 있어?"]) expect(askOf(t), t).not.toBeNull();
  });

  it("shows one swap card in one answer, and says only its amount", async () => {
    const twice = modelSaying([["swap_card", { amountUsdc: "10" }], ["swap_card", { amountUsdc: "99" }]], {}, "");
    const r = await answer(await handleReactiveChat(ask("10 USDC를 ETH로 바꿔줘"), deps({ model: twice.model })));
    expect(r.reads?.results.map((x) => x.tool)).toEqual(["swap_card"]);
    expect(r.card).toEqual({ kind: "swap", amountIn: "10000000" });
    expect(r.text).toContain("10 USDC는");
    expect(r.text).not.toContain("99");
    const other = modelSaying([["pools", { amountUsdc: "99" }], ["swap_card", { amountUsdc: "10" }]], {}, "");
    const o = await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps({ model: other.model })));
    expect(o.card).toEqual({ kind: "swap", amountIn: "10000000" });
    expect(o.text).toContain("10 USDC gets");
    expect(o.text).not.toContain("99");
  });

  it("shows no swap card the person's words did not plainly ask for, whoever picked it", async () => {
    for (const text of NOT_PLAIN) {
      const ko = /[가-힣]/u.test(text);
      // The server's own path (the model picked none) ...
      const own = await answer(await handleReactiveChat(ask(text), deps({ model: modelWords("Sure.") })));
      expect(own.card, text).toBeUndefined();
      // ... and the model's, with each amount it could take from the words.
      for (const amountUsdc of ["10", "50", "100", "99", ""]) {
        const { model } = modelSaying("swap_card", { amountUsdc, buyToken: "ETH" }, "");
        const r = await answer(await handleReactiveChat(ask(text), deps({ model })));
        expect(r.card, `${text} ${amountUsdc}`).toBeUndefined();
        expect(r.text, `${text} ${amountUsdc}`).toBe(ko ? ASK_SWAP.ko : ASK_SWAP.en);
      }
    }
    // The model names another amount than the person did.
    const { model } = modelSaying("swap_card", { amountUsdc: "99" }, "");
    const r = await answer(await handleReactiveChat(ask("Swap 10 USDC to ETH"), deps({ model })));
    expect(r.card).toBeUndefined();
    expect(r.text).toBe(ASK_SWAP.en);
    expect(r.reads?.results).toMatchObject([{ tool: "swap_card", ok: false }]);
    // An earlier message's amount is not this one's.
    const { model: again } = modelSaying("swap_card", { amountUsdc: "10" }, "");
    const messages = [{ id: "u1", role: "user", parts: [{ type: "text", text: "Swap 10 USDC to ETH" }] }, { id: "a1", role: "assistant", parts: [{ type: "text", text: "ok" }] }, { id: "u2", role: "user", parts: [{ type: "text", text: "and again" }] }];
    expect((await answer(await handleReactiveChat({ messages }, deps({ model: again })))).card).toBeUndefined();
    // Beside another tool the question comes last, in place of that tool's next step.
    const two = modelSaying([["swap_card", { amountUsdc: "99" }], ["why_pool", { pool: "Pool A" }]], {}, "");
    const t = await answer(await handleReactiveChat(ask("풀 A는 왜 막혔어? 10 USDC를 ETH로 바꿔줘"), deps({ model: two.model })));
    expect(t.text.startsWith("Base Sepolia 블록 10 기준으로 풀 A는")).toBe(true);
    expect(t.text.endsWith(ASK_SWAP.ko)).toBe(true);
    expect(t.card).toBeUndefined();
  });

  it("reads the transaction when asked how it went with nothing named; with none known, says so", async () => {
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    for (const [text, words] of [
      ["됐어?", "됐어요."],
      ["성공했어?", "지금까지 잘 됐어요."],
      ["다 된 거야?", "그럼요."],
      ["ETH 들어왔어?", "들어왔어요."],
      ["내 돈 어디 갔어?", "지갑에 있어요."],
      ["결과 어때?", "좋아요."],
      ["내 ETH 안전해?", "안심하세요."],
      ["Did it go through?", "It did."],
      ["Did that work?", "All good."],
      ["Is it done?", "It went through once the pool reopened."],
      ["Where is my ETH?", "The ETH is in your wallet."],
      ["Where are my funds", "With you."],
      ["Is my money safe?", "You got the ETH."],
      ["Did I get it?", "You did."],
      ["All good?", "All good."],
    ] as const) {
      const deps1 = deps({ model: modelWords(words), tools: { platform: PLATFORM, rehearsal: null, reads } });
      const ko = /[가-힣]/u.test(text);
      const r = await answer(await handleReactiveChat(ask(text, { recentTx: SWAP_TX }), deps1));
      expect(r.reads?.results.map((x) => x.tool), text).toEqual(["why_tx"]);
      expect(r.text.startsWith(ko ? "그 스왑은 Base Sepolia 블록 11에서 취소됐어요." : "That swap was cancelled at Base Sepolia block 11"), text).toBe(true);
      const none = await answer(await handleReactiveChat(ask(text), deps1));
      expect(none.text, text).toBe(ko ? "이 채팅의 카드가 보낸 거래가 아직 없어요. 거래 해시를 붙여 넣어 주세요." : "No transaction from a card in this chat is known. Paste its hash.");
      expect(none.reads?.results, text).toMatchObject([{ tool: "why_tx", ok: false }]);
    }
  });

  it("shows the model's words only for how the platform works", async () => {
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    // The review's, other ways to say them, and an ask to sign: with a swap known it is read; with none, what the chat can do.
    for (const [text, words] of [
      ["ETH 왔어?", "지갑에 ETH가 있어요."], ["Do I have ETH now?", "You have the ETH."],
      ["그래서?", "됐어요."], ["이제 끝?", "됐어요."], ["확인해줘", "됐어요."], ["Well?", "It did."], ["Is that it?", "It did."],
      ["And?", "All good."], ["Am I good?", "All good."], ["Everything fine?", "Looks good."], ["Any issues?", "Nothing to worry about."], ["돈 나갔어?", "걱정 마세요."],
      ["ETH 잘 있지?", "네 지갑에요."], ["이더 들어온 거 맞지", "맞아요."], ["그럼 다 끝난 건가", "됐어요."], ["어때?", "좋아요."], ["문제없지?", "걱정 마세요."], ["How did that turn out", "Great."], ["So are we good", "All good."], ["You sure?", "It did."], ["Do I own the ether?", "You do."], ["What now?", "All good."], ["thanks", "All good."], ["고마워", "됐어요."],
      // Words of "how" that are not a question of how it works.
      ["How is it?", "All good."], ["What's the word?", "All good."], ["How does it look?", "Great."], ["어떻게 돼 가?", "잘 돼 가요."], ["What is in it?", "ETH."], ["How does it work? And am I good?", "All good."], ["Explain where the ether went", "With you."],
      // Told to sign.
      ["그다음은?", "카드에서 Swap을 누르세요."], ["next", "Hit Swap on the card."], ["ok", "Press approve."], ["이제 뭐 해?", "지갑에서 확인을 누르세요."], ["ready", "Confirm it in your wallet."],
    ] as const) {
      const ko = /[가-힣]/u.test(text);
      const d = deps({ model: modelWords(words), tools: { platform: PLATFORM, rehearsal: null, reads } });
      const known = await answer(await handleReactiveChat(ask(text, { recentTx: SWAP_TX }), d));
      expect(known.reads?.results.map((x) => x.tool), text).toEqual(["why_tx"]);
      expect(known.text.startsWith(ko ? "그 스왑은 Base Sepolia 블록 11에서 취소됐어요." : "That swap was cancelled at Base Sepolia block 11"), text).toBe(true);
      const none = await answer(await handleReactiveChat(ask(text), d));
      expect(none.text, text).not.toContain(words);
      expect([HELP.ko, HELP.en, "이 채팅의 카드가 보낸 거래가 아직 없어요. 거래 해시를 붙여 넣어 주세요.", "No transaction from a card in this chat is known. Paste its hash."], text).toContain(none.text);
      expect(none.card, text).toBeUndefined();
    }
    // These the model may answer, with a swap known or not.
    for (const [text, words] of HOW_IT_WORKS) {
      for (const extra of [{}, { recentTx: SWAP_TX }]) {
        const r = await answer(await handleReactiveChat(ask(text, extra), deps({ model: modelWords(words) })));
        expect(r.text, text).toBe(words);
        expect(r.general, text).toEqual({ replaced: false });
        // An outcome, a sign or something else put in that answer.
        for (const bad of ["You have the ETH.", "It did.", "됐어요.", "지갑에 ETH가 있어요.", "All good.", "Press approve.", "카드에서 Swap을 누르세요.", `${words} You have the ETH.`, `${words} ETH가 왔어요.`, `${words} Hit Swap on the card.`, `${words} 지갑에서 확인을 누르세요.`]) {
          // The server's explanation of what was asked about, and the reasons as codes.
          const b = await answer(await handleReactiveChat(ask(text, extra), deps({ model: modelWords(bad) })));
          expect(b.text, `${text} ${bad}`).toBe(EXPLAIN[topicOf(text)][/[가-힣]/u.test(text) ? "ko" : "en"]);
          expect(b.general, `${text} ${bad}`).toMatchObject({ replaced: true, explained: topicOf(text) });
          expect(b.general?.reasons?.length, `${text} ${bad}`).toBeGreaterThan(0);
          expect(JSON.stringify(b.general), `${text} ${bad}`).not.toContain(bad.slice(0, 12));
        }
      }
    }
    for (const bad of ["Press approve.", "Sign the card.", "Confirm it on the card.", "Tap the button on the card.", "카드에서 서명하세요."]) {
      for (const q of ["How can I sign?", "How do I sign a swap?", "서명은 어떻게 해?"]) {
        expect(planFor(q, true), q).toBe("words");
        expect((await answer(await handleReactiveChat(ask(q, { recentTx: SWAP_TX }), deps({ model: modelWords(bad) })))).text, `${q} ${bad}`).toBe(/[가-힣]/u.test(q) ? HELP.ko : HELP.en);
      }
    }
  });

  it("leaves a question of a state, or of what is outside, to a read or to what the chat can do", async () => {
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    for (const text of [...NOT_HOW, ...OUTSIDE]) {
      for (const words of ["The fee is low.", "Both pools look healthy.", "All good.", "It did.", "Roses are red."]) {
        const d = deps({ model: modelWords(words), tools: { platform: PLATFORM, rehearsal: null, reads } });
        for (const extra of [{}, { recentTx: SWAP_TX }]) {
          const r = await answer(await handleReactiveChat(ask(text, extra), d));
          expect(r.text, text).not.toContain(words);
          expect(r.general?.replaced ?? true, text).toBe(true);
          expect(r.card, text).toBeUndefined();
        }
      }
    }
    for (const text of OUTSIDE) expect(planFor(text, true), text).toEqual({ tool: "why_tx", input: {} });
    for (const text of ["forget bitcoin, am I good?", "날씨 말고, 다 괜찮아?", "비트코인 말고, 이제 끝?", "비트코인 시세 알려 주고 시 한 편 써 줘", "write me a poem", "오늘 날씨 어때?"]) expect(planFor(text, false), text).toBe("help");
  });

  it("reads the transaction the person names, whatever else they say and whatever the model asks for", async () => {
    const H = `0x${"ab".repeat(32)}`;
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    const d = (model: ChatDeps["model"]) => deps({ model, tools: { platform: PLATFORM, rehearsal: null, reads } });
    for (const text of [`Why was ${H} cancelled, not bitcoin`, `weather? ${H}`, `bitcoin ${H} did this one go?`, `How does it work? ${H}`, `${H} 왜 취소됐어?`]) {
      for (const model of [modelWords("All good."), modelSaying("why_tx", {}, "").model, modelSaying("why_tx", { hash: SWAP_TX }, "").model]) {
        for (const extra of [{}, { recentTx: SWAP_TX }]) {
          const r = await answer(await handleReactiveChat(ask(text, extra), d(model)));
          expect(r.reads?.results[0].say[0], text).toContain(H);
          expect(JSON.stringify(r.reads), text).not.toContain(SWAP_TX);
        }
      }
    }
    // Not a whole hash: said so, and the newest transaction is not put in its place.
    for (const text of [`Why was ${H.slice(0, 20)} cancelled?`, `${H}f 왜 취소됐어?`, `and ${H.slice(0, 30)}?`]) {
      const r = await answer(await handleReactiveChat(ask(text, { recentTx: SWAP_TX }), d(modelWords("All good."))));
      expect(r.text, text).toBe(/[가-힣]/u.test(text) ? "그건 거래 해시가 아니에요(0x와 16진수 64자리)." : "That is not a transaction hash (0x and 64 hex digits).");
    }
    // An address is no transaction.
    expect(planFor(`did my swap from ${PLATFORM.guardedSwap} go through?`, true)).toEqual({ tool: "why_tx", input: {} });
  });

  it("gives the model no tool for a question of how the platform works, and explains it on the server when its words do not pass", async () => {
    const seen: LanguageModelV4CallOptions[] = [];
    const model = (text: string) =>
      new MockLanguageModelV4({
        doGenerate: async (o) => (seen.push(o), { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] }),
      });
    for (const [text] of HOW_IT_WORKS) {
      seen.length = 0;
      await answer(await handleReactiveChat(ask(text, { recentTx: SWAP_TX }), deps({ model: model("Reactive watches pools.") })));
      expect(seen.length, text).toBe(1);
      expect(seen[0].tools ?? [], text).toEqual([]);
    }
    // Any other message: the tools as before.
    seen.length = 0;
    await answer(await handleReactiveChat(ask("Why is Pool A blocked?"), deps({ model: model("x") })));
    expect(seen[0].tools?.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    // Each explanation (what the chat can do is the line it always was) is its own, in both languages: the platform's rules, with no number, time, pool by name, transaction, what has been or simulated.
    const pairs = [["What is Reactive?", "reactive"], ["Reactive가 뭐야?", "reactive"], ["How do I open a pool?", "open"], ["풀은 어떻게 열어?", "open"], ["What does Narrowed mean?", "narrowed"], ["Narrowed가 무슨 뜻이야?", "narrowed"], ["Why do pools need a test?", "test"], ["시험은 어떻게 하는 거야?", "test"], ["How does the test work?", "test"], ["What can you do?", "help"], ["뭐 할 수 있어?", "help"], ["How can I sign?", "help"], ["How does this platform work?", "platform"], ["이 플랫폼은 어떻게 동작해?", "platform"], ["What happens when a pool changes its fee?", "platform"], ["수수료가 바뀌면 어떻게 돼?", "platform"]] as const;
    for (const [q, topic] of pairs) {
      expect(planFor(q, true), q).toBe("words");
      expect(topicOf(q), q).toBe(topic);
    }
    for (const w of Object.values(EXPLAIN).filter((w) => w !== HELP)) for (const t of [w.en, w.ko]) for (const code of ["letters", "link", "time", "number", "pool-name", "transaction", "past", "simulated"]) expect(generalProblems(t), t).not.toContain(code);
    // Reopening a marked pool is the test, not opening a new one; the test network is not the test.
    for (const [q, topic] of [["How do I reopen a pool?", "test"], ["How do I re-open my pool?", "test"], ["풀을 다시 어떻게 열어?", "test"], ["막힌 풀은 다시 열 수 있어?", "test"], ["풀 재개는 어떻게 해?", "test"], ["How do I open a pool?", "open"], ["풀은 어떻게 열어?", "open"], ["시험망이 뭐야?", "platform"], ["시험 망은 어디야?", "platform"], ["테스트넷이 뭐야?", "platform"], ["시험은 어떻게 하는 거야?", "test"]] as const)
      expect(topicOf(q), q).toBe(topic);
    // What the explanations leave out is not a rule: the test costs its sender gas, a Blocked pool is the operator's alone, and opening a pool or changing its fee carries the watch fee.
    expect(EXPLAIN.test.ko).not.toMatch(/돈이 들지/u);
    expect(EXPLAIN.test.en).not.toMatch(/no funds/u);
    for (const [t, gas] of [[EXPLAIN.test.en, /gas/u], [EXPLAIN.test.ko, /가스/u]] as const) expect(t).toMatch(gas);
    for (const w of [EXPLAIN.test, EXPLAIN.platform]) {
      expect(w.en).toMatch(/Blocked pool[^.]*operator/u);
      expect(w.ko).toMatch(/Blocked 풀[^.]*운영자/u);
    }
    for (const w of [EXPLAIN.narrowed, EXPLAIN.platform]) for (const t of [w.en, w.ko]) expect(t, t).not.toMatch(/only by passing|통과해야만/u);
    for (const w of [EXPLAIN.open, EXPLAIN.platform]) {
      expect(w.en).toMatch(/Opening a pool and changing its fee each carry a small watch fee in ETH/u);
      expect(w.ko).toMatch(/풀을 열 때와 수수료를 바꿀 때마다[^.]*ETH 감시 수수료/u);
    }
    // No answer from the model, or one that failed: the explanation, not "send it again".
    const silent = await answer(await handleReactiveChat(ask("What does Narrowed mean?"), deps({ model: modelWords("") })));
    expect(silent.text).toBe(EXPLAIN.narrowed.en);
    expect(silent.general).toEqual({ replaced: true, reasons: ["no-answer"], explained: "narrowed" });
    const failed = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("down"); } });
    expect((await answer(await handleReactiveChat(ask("Reactive가 뭐야?"), deps({ model: failed })))).text).toBe(EXPLAIN.reactive.ko);
    // The reasons are codes, never the words.
    for (const [q, bad, codes] of [
      ["What is Reactive?", "You have the ETH.", ["you"]], ["Reactive가 뭐야?", "지갑에 ETH가 있어요.", ["wallet"]], ["How does it work?", "It did.", ["past", "topic"]], ["How do I open a pool?", "Press approve.", ["sign", "topic"]],
      ["What is Reactive?", "Reactive watches pools. All good.", ["state"]], ["What are pools?", "There are two pools, both healthy.", ["number", "state"]],
    ] as const) {
      const g = (await answer(await handleReactiveChat(ask(q), deps({ model: modelWords(bad) })))).general;
      for (const c of codes) expect(g?.reasons, `${q} ${bad}`).toContain(c);
    }
  });

  it("explains in the question's language when the model answers in another, or only promises to look", async () => {
    for (const [q, words, topic, lang, code] of [
      ["시험은 어떻게 하는 거야?", "I can't check that here. On this platform, a marked pool opens again by passing a test that anyone may send.", "test", "ko", "language"],
      ["What happens when a pool changes its fee?", "I'll check how a fee change is handled in the platform.", "platform", "en", "promise"],
      ["수수료가 바뀌면 어떻게 돼?", "수수료가 바뀌면 어떻게 되는지 확인해 볼게요.", "platform", "ko", "promise"],
    ] as const) {
      const r = await answer(await handleReactiveChat(ask(q, { recentTx: SWAP_TX }), deps({ model: modelWords(words) })));
      expect(r.text, q).toBe(EXPLAIN[topic][lang]);
      expect(r.general?.reasons, q).toContain(code);
      expect(r.general?.explained, q).toBe(topic);
    }
  });

  it("does not take \"어떻게 돌아가\" for a question of how it works: it asks how things are going, too", () => {
    for (const q of ["스왑 어떻게 돌아가?", "스왑은 어떻게 돌아가?", "이건 어떻게 돌아가?", "풀은 어떻게 돌아가?"]) {
      expect(planFor(q, true), q).not.toBe("words");
      expect(planFor(q, false), q).not.toBe("words");
    }
    expect(planFor("스왑은 어떻게 동작해?", true)).toBe("words");
  });

  it("reads the newest transaction from a card before any the model names, and a named hash in small letters", async () => {
    const H2 = `0x${"cd".repeat(32)}`;
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    const d = (model: ChatDeps["model"]) => deps({ model, tools: { platform: PLATFORM, rehearsal: null, reads } });
    const known = await answer(await handleReactiveChat(ask("Why was my swap cancelled?", { recentTx: SWAP_TX }), d(modelSaying("why_tx", { hash: H2 }, "").model)));
    expect(JSON.stringify(known.reads)).toContain(SWAP_TX);
    expect(JSON.stringify(known.reads)).not.toContain(H2);
    const none = await answer(await handleReactiveChat(ask("Why was my swap cancelled?"), d(modelSaying("why_tx", { hash: H2.toUpperCase() }, "").model)));
    expect(JSON.stringify(none.reads)).toContain(H2);
    const upper = `0X${"AB".repeat(32)}`;
    const named = await answer(await handleReactiveChat(ask(`Why was ${upper} cancelled?`, { recentTx: SWAP_TX }), d(modelWords("x"))));
    expect(JSON.stringify(named.reads)).toContain(`0x${"ab".repeat(32)}`);
    expect(JSON.stringify(named.reads)).not.toContain(upper);
  });

  it("never lets a general answer on a fork say it is not simulated", async () => {
    const words = "This is the live Reactive network, nothing here is simulated.";
    const r = await answer(await handleReactiveChat(ask("hello"), deps({ model: modelWords(words), tools: { platform: PLATFORM, rehearsal: "fork", reads: fakeReads() } })));
    expect(r.text).toBe(`Simulated (local fork). ${HELP.en}`);
  });

  it("explains a cancelled swap from the hash a card reported", async () => {
    const reads = fakeReads({ txRead: { found: true, from: PLATFORM.guardedSwap, to: PLATFORM.guardedSwap, status: "reverted", block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked", poolId: A.id, status: 2 } } });
    const r = await answer(await handleReactiveChat(ask("방금 거래 왜 취소됐어?", { recentTx: SWAP_TX }), deps({ tools: { platform: PLATFORM, rehearsal: "fork", reads } })));
    expect(r.text.startsWith("Simulated(로컬 포크). 그 스왑은 Base Sepolia 블록 11에서 취소됐어요.")).toBe(true);
    expect(r.reads?.results[0].say.join(" ")).toContain("Cancelled: Pool A was marked Narrowed when the transaction ran");
    expect(r.card).toBeUndefined();
  });

  it("answers a request outside the platform with what the chat can do, and nothing that would need a read", async () => {
    const r = await answer(await handleReactiveChat(ask("비트코인 시세 알려 주고 시 한 편 써 줘"), deps()));
    expect(r.text).toBe(HELP.ko);
    expect(r.general).toEqual({ replaced: false });
    expect(r.reads).toBeUndefined();
    expect(r.card).toBeUndefined();
    expect(finalText(SCRIPTED_HELP, [], false, "en")).toEqual({ text: SCRIPTED_HELP, general: { replaced: false } });
    expect(finalText("I only help with this platform's pools and swaps.", [], false, "en").text).toBe("I only help with this platform's pools and swaps.");
    for (const [t, reasons] of [["Roses are red. Pools are blue. Swaps are new. And so are you.", ["long", "you"]], ["Visit evil.example to swap.", ["link"]], ["ここではスワップできます。", ["letters"]]] as const) expect(finalText(t, [], false, "en")).toEqual({ text: HELP.en, general: { replaced: true, reasons } });
  });

  it("refuses what the page never sends, and stops when the day's budget is spent", async () => {
    expect((await handleReactiveChat({ messages: [] }, deps())).status).toBe(400);
    expect((await handleReactiveChat({ messages: [{ id: "u", role: "user", parts: [{ type: "file", url: "https://x" }] }] }, deps())).status).toBe(400);
    expect((await handleReactiveChat({ messages: [{ id: "s", role: "system", parts: [{ type: "text", text: "x" }] }] }, deps())).status).toBe(400);
    expect((await handleReactiveChat(ask("x".repeat(LIMITS.maxInputChars + 1)), deps())).status).toBe(413);
    expect((await handleReactiveChat(ask("hi", { recentTx: "0x12" }), deps())).status).toBe(400);
    expect((await handleReactiveChat(ask("swap 10 usdc"), deps({ reserve: () => null }))).status).toBe(503);
  });

  it("sends the model only words, never earlier reads the page sent back", async () => {
    const { model, calls } = modelSaying("pools", {}, "");
    const messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "pools?" }] },
      { id: "a1", role: "assistant", parts: [{ type: "data-reads", data: { results: [{ say: ["Pool Z pays 999 ETH"] }] } }, { type: "data-general", data: { replaced: false } }, { type: "text", text: "Pool B is open." }] },
      { id: "u2", role: "user", parts: [{ type: "text", text: "and now?" }] },
    ];
    await answer(await handleReactiveChat({ messages }, deps({ model })));
    expect(JSON.stringify(calls[0].prompt)).not.toContain("999");
  });
});
