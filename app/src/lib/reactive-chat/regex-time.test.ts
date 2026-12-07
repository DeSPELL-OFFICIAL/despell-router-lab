import { describe, expect, it } from "vitest";
import { chatLimits } from "@/lib/hsk-chat/guard";
import { PLATFORM } from "@/lib/reactive/fixture";
import { generalProblems } from "./general";
import { planFor, swapAsked } from "./intent";
import { langOf } from "./reply";
import { scriptedModel } from "./scripted";
import { handleReactiveChat } from "./server";
import { fakeReads } from "./test-kit";

/* The regexes run synchronously: no timer can stop one that backtracks, so each has to be quick on words made to slow it. */

const LIMITS = chatLimits({});
const SLOW_ON: readonly [head: string, unit: string, tail: string][] = [
  // The review's: separators that could be read in more than one way.
  ...["  now", " , now", " ,now", ",  please", "   for me", "\n\nthanks"].map((u): [string, string, string] => ["swap 10 usdc to eth", u, "x"]),
  ...["now, ", "now  ", "now ,", "hi,, ", "can you  "].map((u): [string, string, string] => ["", u, "swap x"]),
  ...["지금  ", "안녕, ", "안녕하세요, "].map((u): [string, string, string] => ["", u, "x"]),
  ["swap 10 usdc", " ", "x"], ["swap 10 usdc to eth", " ", "x"], ["10 usdc", " ", "x"], ["10 usdc를 eth로", " ", "x"], ["10 usdc를 eth로 바꿔줘", "!", "x"], ["swap 10 usdc to eth", "?!", "x"],
  ["", "왜", ""], ["", "why ", ""], ["", "왜?", " "], ["", "is it ", ""], ["", "my eth ", ""], ["", "where is ", ""], ["", "what does ", ""], ["", "pool ", ""], ["풀", " ", "x"], ["", "set ", ""], ["", "eth ", ""],
  ["", "1", ""], ["", "1.", ""], ["", "1,", ""], ["", "10 usdc ", ""], ["", "0x", ""], ["", "a", ""], ["", "a-", ""], ["", "-", ""],
  ["how do i open", " a", "?"], ["how does the test", " a", " work"], ["how does the test", " work", "x"], ["what happens when a pool", " a", "1"], ["", "how does it work? ", ""], ["explain the ", "reactive ", ""], ["풀 어떻게 하는", " 가", "x"], ["", "풀 ", "어떻게"], ["", "가", " 풀 어떻게 해"], ["", "reactive가 뭐야? ", ""], ["tell me how the test", " a", "x"], ["the ", "pool ", "x"], ["", "the a ", "x"], ["서명은 어떻게 해", " ", "x"], ["0x", "a", "x"], ["", "0xa ", ""], ["", "just ", ""], ["", "it ", "x"], ["", "풀고 있", ""], ["", "확인 ", "x"], ["", "네 ", ""],
  ["", "please ", ""], ["", "written ", ""], ["", "서명 ", ""], ["", " ", "x"], ["", "!", "x"], ["", ". ", ""], ["", "\n", "x"], ["", "the last ", ""], ["", "one ", ""], ["", "every ", ""],
];
const fill = ([head, unit, tail]: (typeof SLOW_ON)[number], length: number) => head + unit.repeat(Math.max(1, Math.floor((length - head.length - tail.length) / unit.length))) + tail;
const ms = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe("the time the regexes take", () => {
  it("is short for the person's words and the model's at 400 characters, the default limit", () => {
    expect(LIMITS.maxInputChars).toBe(400);
    for (const s of SLOW_ON) {
      const t = fill(s, 400);
      expect(t.length).toBeLessThanOrEqual(400);
      for (const [name, f] of [["planFor", (x: string) => planFor(x, false)], ["swapAsked", swapAsked], ["langOf", langOf], ["generalProblems", (x: string) => generalProblems(x, x)]] as const) expect(ms(() => f(t)), `${name} ${JSON.stringify(s)}`).toBeLessThan(50);
    }
  });

  it("stays bounded at 4000, the most the limit can be set to and more than the model can write", () => {
    for (const s of SLOW_ON) {
      const t = fill(s, 4000);
      for (const [name, f] of [["planFor", (x: string) => planFor(x, false)], ["swapAsked", swapAsked], ["langOf", langOf], ["generalProblems", (x: string) => generalProblems(x, x)]] as const) expect(ms(() => f(t)), `${name} ${JSON.stringify(s)}`).toBeLessThan(500);
    }
  });

  it("reads a count of pools in Korean in one pass: the model's words after \"풀\" and many spaces", () => {
    // Two spaces read one after the other made this square: 72 ms at 8000 characters, so a second at 40000.
    const t = "풀" + " ".repeat(40_000) + "두";
    expect(ms(() => generalProblems(t, t))).toBeLessThan(150);
    expect(generalProblems("풀이 두 개 있어요.")).toContain("number");
    expect(generalProblems("풀 두 개가 있어요.")).toContain("number");
  });

  it("is not spent on a message over the limit: that is refused first", async () => {
    const reads = fakeReads();
    let asked = 0;
    const model = scriptedModel();
    const counting = { ...model, doGenerate: (o: Parameters<typeof model.doGenerate>[0]) => (asked++, model.doGenerate(o)) };
    const text = "swap 10 usdc to eth" + "  now".repeat(100_000) + "x";
    const body = { messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }] };
    const started = performance.now();
    const res = await handleReactiveChat(body, { model: counting, limits: LIMITS, tools: { platform: PLATFORM, rehearsal: null, reads } });
    expect(res.status).toBe(413);
    expect(performance.now() - started).toBeLessThan(200);
    expect(asked).toBe(0);
    // Split over parts, it is still one message's length.
    const parts = Array.from({ length: 20 }, () => ({ type: "text", text: "  now".repeat(20) }));
    expect((await handleReactiveChat({ messages: [{ id: "u1", role: "user", parts }] }, { model: counting, limits: LIMITS, tools: { platform: PLATFORM, rehearsal: null, reads } })).status).toBe(413);
    expect(asked).toBe(0);
  });
});
