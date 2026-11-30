import { APICallError } from "@ai-sdk/provider";
import { readUIMessageStream, type UIMessageChunk } from "ai";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { ANSWER_MS, FIRST_WAIT_MS, LATE_LINE, MODEL_TOTAL_MS, MODEL_WAIT_MS, SLOW_LINE, WETH_LINE } from "./answer";
import { handleChat } from "./chat-server";
import { flowState } from "./flow";
import { chatLimits } from "./guard";
import { eventsFromMessages, type HskUIMessage } from "./messages";
import { makeChatModel } from "./model";
import { statesFromMessages } from "./state";
import { runStubTool, type Outcome } from "./stub-tools";
import { toViemTypedData } from "./typed-data";
import type { RunTool, ToolAnswer, TypedData } from "./types";

/*
  A model that is slow, busy or stops half way. No answer is left empty or ends
  in the middle of a sentence; what follows a payment or a signature goes on
  without the model; and nothing starts by itself that the person did not ask
  for or sign.
*/

type Behaviour = "ok" | "hang" | "busy" | "cut" | "cut-error" | "empty" | "call-hang" | "half-call";
const PARTIAL = "The first part is whole. This is a simulated demo, so no";

/** The scripted model, but each call to it (one per step) behaves as told; the last one repeats. */
function model(...plan: Behaviour[]) {
  const calls: Behaviour[] = [];
  const inner = makeChatModel({ kind: "stub" }) as unknown as { doStream: (o: { abortSignal?: AbortSignal }) => Promise<{ stream: ReadableStream<{ type: string }> }> };
  const doStream = inner.doStream.bind(inner);
  inner.doStream = async (o) => {
    const b = plan.length > 1 ? plan.shift()! : plan[0];
    calls.push(b);
    // As the provider's client throws it: one the SDK would try again by itself.
    if (b === "busy") throw new APICallError({ message: "Model busy, retry later", url: "https://llm.example", requestBodyValues: {}, statusCode: 429, isRetryable: true });
    if (b === "call-hang" || b === "half-call") {
      // The scripted step's own call, whole or only begun, and then silence: the stream is never closed.
      const out: unknown[] = [];
      for await (const x of (await doStream(o)).stream as unknown as AsyncIterable<{ type: string; toolCallId?: string; toolName?: string }>) {
        if (x.type === "finish") break;
        if (x.type === "tool-call" && b === "half-call") out.push({ type: "tool-input-start", id: x.toolCallId, toolName: x.toolName }, { type: "tool-input-delta", id: x.toolCallId, delta: '{"sell' });
        else out.push(x);
      }
      return { stream: new ReadableStream({ start: (c) => out.forEach((x) => c.enqueue(x as never)) }) };
    }
    if (b === "hang") return { stream: new ReadableStream() };
    if (b === "empty") return { stream: new ReadableStream({ start(c) { for (const x of [{ type: "stream-start", warnings: [] }, { type: "finish", usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } }, finishReason: { unified: "stop", raw: undefined } }]) c.enqueue(x as never); c.close(); } }) };
    if (b === "cut" || b === "cut-error")
      return {
        stream: new ReadableStream({
          start(c) {
            for (const x of [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: PARTIAL }]) c.enqueue(x as never);
            if (b === "cut-error") c.enqueue({ type: "error", error: new Error("gone") } as never);
          },
        }),
      };
    return doStream(o);
  };
  return { model: inner as never, calls };
}

function tools(outcome: Outcome = "good", refuse: (name: string) => ToolAnswer | undefined = () => undefined) {
  const calls: string[] = [];
  const run: RunTool = async (name, args) => {
    if (!name.startsWith("hsp_") || name === "hsp_pay") calls.push(name);
    return refuse(name) ?? runStubTool(name, args, undefined, { outcome });
  };
  return { calls, run };
}

let n = 0;
const user = (text: string, metadata?: HskUIMessage["metadata"]): HskUIMessage => ({ id: `s${++n}`, role: "user", parts: [{ type: "text", text }], metadata });
const toolsOf = (m: HskUIMessage) => m.parts.filter((p) => p.type.startsWith("tool-")).map((p) => p.type.slice(5));
const outputOf = (m: HskUIMessage, name: string) => (m.parts.find((p) => p.type === `tool-${name}`) as unknown as { output: ToolAnswer & { commitmentId: string; card: Record<string, unknown> } }).output;
const textOf = (m: HskUIMessage) => m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ");

const FAST = { modelFirstWaitMs: 60, modelWaitMs: 60, modelTotalMs: 400 };
async function turn(messages: HskUIMessage[], m: never, run: RunTool, extra: Record<string, unknown> = {}) {
  const res = await handleChat({ messages, account: ACCOUNT }, { model: m, runTool: run, limits: chatLimits({}), ...FAST, ...extra });
  expect(res.status).toBe(200);
  const chunks = (await res.text()).split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)) as UIMessageChunk);
  expect(chunks.at(-1)?.type).toBe("finish");
  let reply: HskUIMessage | undefined;
  for await (const x of readUIMessageStream<HskUIMessage>({ stream: new ReadableStream({ start(c) { chunks.forEach((k) => c.enqueue(k)); c.close(); } }) })) reply = x;
  // Every answer ends on words, and on a whole sentence; nothing is left half done.
  expect(reply!.parts.at(-1)?.type).toBe("text");
  expect(textOf(reply!)).toMatch(/[.?!]$/);
  for (const p of reply!.parts) if (p.type.startsWith("tool-")) expect(["output-available", "output-error"]).toContain((p as { state: string }).state);
  messages.push(reply!);
  return reply!;
}

const KEY = generatePrivateKey();
const PAYER = privateKeyToAccount(KEY);
const ACCOUNT = PAYER.address;
const ok = () => model("ok").model;

/** A conversation up to the person's payment report (not yet answered). */
async function paid(run: RunTool) {
  const messages: HskUIMessage[] = [user("Buy WETH with 5 USDC on Base.")];
  const first = await turn(messages, ok(), run);
  const id = outputOf(first, "seller_offers").commitmentId;
  const flowId = (outputOf(first, "hsp_pay").card as { flowId: string }).flowId;
  let st = { ...(statesFromMessages(messages).get(id) ?? {}) } as Record<string, string>;
  const step = async (name: string, args: Record<string, unknown>) => {
    const a = (await runStubTool(name, { commitmentId: id, flowId, ...args, state: st })) as unknown as { state?: Record<string, string> } & Record<string, unknown>;
    st = { ...st, ...(a.state ?? {}) };
    return a;
  };
  const prep = (await step("hsp_prepare", { payer: ACCOUNT })) as unknown as { typedData: TypedData };
  const fin = (await step("hsp_finalize", { signature: await PAYER.signTypedData(toViemTypedData(prep.typedData)) })) as unknown as { confirm: unknown };
  await step("hsp_submit", { confirmed: fin.confirm });
  await step("hsp_status", {});
  messages.push(user("I paid the route fee on the payment card.", { hsk: { step: "payment", commitmentId: id, flowId, state: { p: st.p! } } }));
  return { messages, id };
}

const said = (text: string): HskUIMessage => ({ id: `s${++n}`, role: "assistant", parts: [{ type: "text", text }] });

/** Pays for a sale on its card, reports it, and takes the answer. */
async function payFor(messages: HskUIMessage[], run: RunTool, id: string, flowId: string) {
  let st = { ...(statesFromMessages(messages).get(id) ?? {}) } as Record<string, string>;
  const step = async (name: string, args: Record<string, unknown>) => {
    const a = (await runStubTool(name, { commitmentId: id, flowId, ...args, state: st })) as unknown as { state?: Record<string, string> } & Record<string, unknown>;
    st = { ...st, ...(a.state ?? {}) };
    return a;
  };
  const prep = (await step("hsp_prepare", { payer: ACCOUNT })) as unknown as { typedData: TypedData };
  const fin = (await step("hsp_finalize", { signature: await PAYER.signTypedData(toViemTypedData(prep.typedData)) })) as unknown as { confirm: unknown };
  await step("hsp_submit", { confirmed: fin.confirm });
  await step("hsp_status", {});
  messages.push(user("I paid the route fee on the payment card.", { hsk: { step: "payment", commitmentId: id, flowId, state: { p: st.p! } } }));
  return turn(messages, ok(), run);
}

/** The same, up to the person's verdict signature. */
async function signed(run: RunTool) {
  const { messages, id } = await paid(run);
  const reply = await turn(messages, ok(), run);
  const typed = (outputOf(reply, "verdict").card as { typedData: TypedData }).typedData;
  messages.push(user("I signed the verdict.", { hsk: { step: "verdict", commitmentId: id, signature: await PAYER.signTypedData(toViemTypedData(typed)) } }));
  return { messages, id };
}

const SLOW: Behaviour[] = ["hang", "busy", "cut", "cut-error"];

describe("a slow or busy model", { timeout: 30_000 }, () => {
  for (const b of SLOW) {
    it(`says so in the first answer, opens nothing, and takes the same words again (${b})`, async () => {
      const { calls, run } = tools();
      const messages = [user("Buy WETH with 5 USDC on Base.")];
      const m = model(b);
      const reply = await turn(messages, m.model, run);
      expect(calls).toEqual([]);
      expect(toolsOf(reply)).toEqual([]);
      expect(textOf(reply)).toBe(b.startsWith("cut") ? `The first part is whole. ${SLOW_LINE}` : SLOW_LINE);
      // The model is not asked again by itself.
      expect(m.calls).toHaveLength(1);
      messages.push(user("Buy WETH with 5 USDC on Base."));
      expect(toolsOf(await turn(messages, ok(), run))).toEqual(["seller_offers", "hsp_pay"]);
    });

    it(`goes on after a payment without the model (${b})`, async () => {
      const { calls, run } = tools("partial");
      const { messages } = await paid(run);
      const m = model(b);
      const reply = await turn(messages, m.model, run);
      expect(toolsOf(reply)).toEqual(["verify_best_execution", "verdict"]);
      expect(calls.filter((c) => c === "verify_best_execution")).toHaveLength(1);
      expect(calls.filter((c) => c === "verdict")).toHaveLength(1);
      expect(textOf(reply)).toContain("The verdict is partial: the seller should get 84% of the fee and 16% should come back to you (simulated, so no fee moves). The route was 8 bps short of the best of those checked, inside the promised 10 bps. The promise was kept.");
      expect(textOf(reply)).not.toContain("simulated demo, so no");
      expect(m.calls).toHaveLength(1);
      // It stops there for the person's signature.
      expect(flowState(eventsFromMessages(messages))).toMatchObject({ stage: "awaiting_verdict_signature", next: [] });
    });

    it(`picks up where a model stopped after calling a tool, and calls nothing twice (${b})`, async () => {
      // After the offers, before the payment card.
      const a = tools();
      const first = [user("Buy WETH with 5 USDC on Base.")];
      const reply = await turn(first, model("ok", b).model, a.run);
      expect(a.calls).toEqual(["seller_offers", "hsp_pay"]);
      expect(toolsOf(reply)).toEqual(["seller_offers", "hsp_pay"]);
      expect(textOf(reply)).toMatch(/was picked by the block's hash\. The payment card is open: pay the route fee on it\.$/);
      // After the payment card, before any words.
      const c = tools();
      const reply2 = await turn([user("Buy WETH with 5 USDC on Base.")], model("ok", "ok", b).model, c.run);
      expect(c.calls).toEqual(["seller_offers", "hsp_pay"]);
      expect(textOf(reply2)).toMatch(/The payment card is open: pay the route fee on it\.$/);
      // After the check, before the verdict.
      const d = tools();
      const { messages } = await paid(d.run);
      d.calls.length = 0;
      const reply3 = await turn(messages, model("ok", b).model, d.run);
      expect(d.calls).toEqual(["verify_best_execution", "verdict"]);
      expect(toolsOf(reply3)).toEqual(["verify_best_execution", "verdict"]);
      expect(textOf(reply3)).toMatch(/The verdict is buy/);
    });

    it(`asks about WETH itself when someone asks for ETH (${b})`, async () => {
      const { calls, run } = tools();
      const messages = [user("Swap 5 USDC to ETH on Base")];
      expect(textOf(await turn(messages, model(b).model, run))).toMatch(new RegExp(`${WETH_LINE.replace(/[?.]/g, "\\$&")}$`));
      messages.push(user("Yes"));
      expect(toolsOf(await turn(messages, ok(), run))).toEqual(["seller_offers", "hsp_pay"]);
      expect(calls).toEqual(["seller_offers", "hsp_pay"]);
    });
  }

  it("ends on words when the model finishes without any", async () => {
    const { run } = tools();
    expect(textOf(await turn([user("How do you know?")], model("empty").model, run))).toBe(SLOW_LINE);
    expect(textOf(await turn([user("Buy WETH with 5 USDC on Base.")], model("ok", "ok", "empty").model, run))).toMatch(/pay the route fee on it\.$/);
  });

  it("waits for a tool that takes longer than it waits for the model", async () => {
    const inner = tools();
    const run: RunTool = async (name, args) => {
      if (name === "seller_offers") await new Promise((r) => setTimeout(r, 300));
      return inner.run(name, args);
    };
    const reply = await turn([user("Buy WETH with 5 USDC on Base.")], ok(), run, { modelWaitMs: 60, modelTotalMs: 100 });
    expect(toolsOf(reply)).toEqual(["seller_offers", "hsp_pay"]);
    expect(inner.calls).toEqual(["seller_offers", "hsp_pay"]);
  });

  it("does not need the model's budget to go on after a payment or a signature", async () => {
    const { run } = tools();
    const { messages } = await paid(run);
    const m = model("ok");
    expect(toolsOf(await turn(messages, m.model, run, { reserve: () => null }))).toEqual(["verify_best_execution", "verdict"]);
    expect(m.calls).toHaveLength(0);
    const s = await signed(run);
    expect(toolsOf(await turn(s.messages, m.model, run, { reserve: () => null }))).toEqual(["settle_and_record", "swap_card"]);
    // Anything the model has to read still needs it.
    expect((await handleChat({ messages: [user("hi")] }, { model: m.model, runTool: run, limits: chatLimits({}), reserve: () => null })).status).toBe(503);
  });

  it("goes on with nothing after the person stopped the answer or left the page", async () => {
    const { calls, run } = tools();
    const { messages } = await paid(run);
    calls.length = 0;
    const left = new AbortController();
    const res = handleChat({ messages, account: ACCOUNT }, { model: model("hang").model, runTool: run, limits: chatLimits({}), modelWaitMs: 5_000, modelTotalMs: 5_000, abortSignal: left.signal });
    setTimeout(() => left.abort(), 30);
    const from = Date.now();
    await (await res).text();
    expect(calls).toEqual([]);
    // At once, not when the wait for the model runs out.
    expect(Date.now() - from).toBeLessThan(2_000);
    // Between two tools of the server's own, too.
    const s = await signed(tools().run);
    const stop = new AbortController();
    const seen: string[] = [];
    const stopping: RunTool = async (name, args) => {
      seen.push(name);
      const a = await runStubTool(name, args, undefined, { outcome: "good" });
      if (name === "settle_and_record") stop.abort();
      return a;
    };
    await (await handleChat({ messages: s.messages, account: ACCOUNT }, { model: ok(), runTool: stopping, limits: chatLimits({}), abortSignal: stop.signal })).text();
    expect(seen.filter((x) => x === "settle_and_record" || x === "swap_card")).toEqual(["settle_and_record"]);
  });

  it("settles what a model used exactly once, however it ended", async () => {
    for (const b of ["ok", ...SLOW] as Behaviour[]) {
      const { run } = tools();
      const used: unknown[] = [];
      await turn([user("Buy WETH with 5 USDC on Base.")], model(b).model, run, { reserve: () => (u: unknown) => void used.push(u) });
      expect(used, b).toHaveLength(1);
    }
  });
});

describe("how long the model is waited for", { timeout: 30_000 }, () => {
  // The real times, fiftyfold faster.
  const REAL = { modelFirstWaitMs: FIRST_WAIT_MS / 50, modelWaitMs: MODEL_WAIT_MS / 50, modelTotalMs: MODEL_TOTAL_MS / 50, answerMs: ANSWER_MS / 50 };
  /** The scripted model, its first chunk of call n after that many (real) seconds. */
  function after(...seconds: number[]) {
    const m = model("ok");
    const inner = m.model as unknown as { doStream: (o: unknown) => Promise<unknown> };
    const doStream = inner.doStream.bind(inner);
    inner.doStream = async (o) => {
      await new Promise((r) => setTimeout(r, ((seconds.length > 1 ? seconds.shift()! : seconds[0]) * 1_000) / 50));
      return doStream(o);
    };
    return m;
  }

  it("is 25 seconds for a person's words, where nothing can stand in for it, and 12 anywhere else", () => {
    expect([FIRST_WAIT_MS, MODEL_WAIT_MS, MODEL_TOTAL_MS, ANSWER_MS]).toEqual([25_000, 12_000, 35_000, 54_000]);
  });

  it("takes a first chunk after 20 seconds, for an order and for a question, and gives up at 26", async () => {
    const { calls, run } = tools();
    expect(toolsOf(await turn([user("Buy WETH with 5 USDC on Base.")], after(20, 0).model, run, REAL))).toEqual(["seller_offers", "hsp_pay"]);
    expect(calls).toEqual(["seller_offers", "hsp_pay"]);
    const { messages } = await paid(tools().run);
    const question = await turn([...messages.slice(0, 2), user("How do you know?")], after(20).model, tools().run, REAL);
    expect(textOf(question)).not.toContain(SLOW_LINE);
    for (const text of ["Buy WETH with 5 USDC on Base.", "How do you know?"]) {
      const late = tools();
      const from = Date.now();
      expect(textOf(await turn([user(text)], after(26).model, late.run, REAL))).toBe(SLOW_LINE);
      expect(late.calls).toEqual([]);
      expect(Date.now() - from).toBeLessThan(REAL.answerMs);
    }
  });

  it("still goes on without it after 12 seconds where the server can: after a payment, and after a tool", async () => {
    const a = tools();
    const { messages } = await paid(a.run);
    const m = after(20);
    const from = Date.now();
    expect(toolsOf(await turn(messages, m.model, a.run, REAL))).toEqual(["verify_best_execution", "verdict"]);
    expect(Date.now() - from).toBeLessThan(REAL.modelWaitMs + 150);
    // The first call comes late, the second not at all: 20 seconds and 12 more, inside the whole answer.
    const b = tools();
    const begin = Date.now();
    const reply = await turn([user("Buy WETH with 5 USDC on Base.")], after(20, 20).model, b.run, REAL);
    expect(toolsOf(reply)).toEqual(["seller_offers", "hsp_pay"]);
    expect(b.calls).toEqual(["seller_offers", "hsp_pay"]);
    expect(Date.now() - begin).toBeLessThan(REAL.answerMs);
  });

  it("waits only 12 once words have begun, and not at all for an error", async () => {
    const from = Date.now();
    expect(textOf(await turn([user("How do you know?")], model("cut").model, tools().run, REAL))).toBe(`The first part is whole. ${SLOW_LINE}`);
    expect(Date.now() - from).toBeLessThan(REAL.modelWaitMs + 150);
    const busy = Date.now();
    expect(textOf(await turn([user("Buy WETH with 5 USDC on Base.")], model("busy").model, tools().run, REAL))).toBe(SLOW_LINE);
    expect(Date.now() - busy).toBeLessThan(150);
  });
});

describe("a model that stops in the middle of a call", { timeout: 30_000 }, () => {
  for (const b of ["call-hang", "half-call"] as const) {
    it(`ends its first answer, and runs the call at most once (${b})`, async () => {
      const { calls, run } = tools();
      const reply = await turn([user("Buy WETH with 5 USDC on Base.")], model(b).model, run);
      // Either the call was run, and the answer goes on from it, or it was not and the person is asked to send it again.
      expect([["seller_offers", "hsp_pay"], []]).toContainEqual(calls);
      expect(toolsOf(reply)).toEqual(calls);
      expect(textOf(reply)).toMatch(calls.length > 0 ? /pay the route fee on it\.$/ : new RegExp(`${SLOW_LINE}$`));
      if (b === "half-call") expect(calls).toEqual([]);
    });

    it(`goes on after a payment, each tool once (${b})`, async () => {
      const { calls, run } = tools("partial");
      const { messages } = await paid(run);
      calls.length = 0;
      const reply = await turn(messages, model(b).model, run);
      expect(calls).toEqual(["verify_best_execution", "verdict"]);
      expect(toolsOf(reply)).toEqual(["verify_best_execution", "verdict"]);
      expect(textOf(reply)).toMatch(/The verdict is partial/);
      // Nothing on screen is left running.
      for (const p of reply.parts) if (p.type.startsWith("tool-")) expect((p as { state: string }).state).toBe("output-available");
    });
  }

  it("waits for a call that is running however the model behaves, and takes its answer once", async () => {
    const inner = tools("good");
    const { messages } = await paid(inner.run);
    inner.calls.length = 0;
    const run: RunTool = async (name, args) => {
      if (name === "verify_best_execution") await new Promise((r) => setTimeout(r, 300));
      return inner.run(name, args);
    };
    const reply = await turn(messages, model("ok", "hang").model, run);
    expect(inner.calls).toEqual(["verify_best_execution", "verdict"]);
    expect(toolsOf(reply)).toEqual(["verify_best_execution", "verdict"]);
  });

  it("ends in time when a tool does not answer, and takes it up again when asked", async () => {
    for (const m of ["ok", "hang"] as const) {
      const inner = tools("good");
      const { messages } = await paid(inner.run);
      inner.calls.length = 0;
      let stuck = true;
      const run: RunTool = async (name, args) => (stuck && name === "verify_best_execution" ? new Promise(() => {}) : inner.run(name, args));
      const from = Date.now();
      const reply = await turn(messages, model(m).model, run, { answerMs: 500 });
      expect(Date.now() - from).toBeLessThan(2_000);
      expect(textOf(reply).endsWith(LATE_LINE)).toBe(true);
      // What was running is closed, not left as running.
      for (const p of reply.parts) if (p.type.startsWith("tool-")) expect((p as { state: string }).state).toBe("output-error");
      stuck = false;
      messages.push(user("Check again"));
      expect(toolsOf(await turn(messages, model("hang").model, run))).toEqual(["verify_best_execution", "verdict"]);
    }
    // A swap that does not answer after a purchase: what was settled is still said.
    const s = await signed(tools("good").run);
    const run: RunTool = async (name, args) => (name === "swap_card" ? new Promise(() => {}) : runStubTool(name, args, undefined, { outcome: "good" }));
    const reply = await turn(s.messages, ok(), run, { answerMs: 500 });
    expect(textOf(reply)).toMatch(/^You signed the verdict\..*Nothing was settled/);
    expect(textOf(reply).endsWith(LATE_LINE)).toBe(true);
    // Nothing was bought yet: the person sends it again.
    const first = await turn([user("Buy WETH with 5 USDC on Base.")], ok(), async () => new Promise(() => {}), { answerMs: 500 });
    expect(textOf(first).endsWith(SLOW_LINE)).toBe(true);
  });

  it("gives every call the server makes an id of its own", async () => {
    const { run } = tools("bad");
    const { messages } = await signed(run);
    await turn(messages, model("hang").model, run);
    messages.push(user("Try another seller"));
    await turn(messages, model("hang").model, run);
    const ids = messages.flatMap((m) => m.parts.flatMap((p) => (p.type.startsWith("tool-") ? [(p as { toolCallId: string }).toolCallId] : [])));
    expect(ids.length).toBeGreaterThanOrEqual(7);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("says who picked the last seller as it was", async () => {
    const { run } = tools("bad");
    const messages = (await signed(run)).messages;
    await turn(messages, ok(), run);
    for (let sale = 2; sale <= 3; sale++) {
      messages.push(user("Try another seller"));
      const reply = await turn(messages, model("hang").model, run);
      const rule = (outputOf(reply, "next_seller").card as { choice: { rule: string; name: string } }).choice;
      expect(textOf(reply)).toBe(`${rule.name} ${sale === 2 ? "was picked by the block's hash" : "is the only seller left"}. The payment card is open: pay the route fee on it.`);
      expect(rule.rule).toBe(sale === 2 ? "block_hash" : "only_one_left");
      if (sale === 3) break;
      // Pay for it, sign its refund, and come back to the choice.
      const id = outputOf(reply, "next_seller").commitmentId;
      const flowId = (outputOf(reply, "hsp_pay").card as { flowId: string }).flowId;
      const checked = await payFor(messages, run, id, flowId);
      const typed = (outputOf(checked, "verdict").card as { typedData: TypedData }).typedData;
      messages.push(user("I signed the verdict.", { hsk: { step: "verdict", commitmentId: id, signature: await PAYER.signTypedData(toViemTypedData(typed)) } }));
      await turn(messages, ok(), run);
    }
  });
});

describe("what the person says instead", { timeout: 30_000 }, () => {
  it("runs nothing on the server for other words after a payment or a signature", async () => {
    // Paid, and the check not yet run.
    const a = tools();
    const p = await paid(a.run);
    a.calls.length = 0;
    const m1 = model("hang");
    const r1 = await turn([...p.messages, said("The check is next."), user("What is the weather?")], m1.model, a.run);
    expect([a.calls, toolsOf(r1), m1.calls.length]).toEqual([[], [], 1]);
    // Signed, and the settlement refused the first time.
    const b = tools("good", (name) => (name === "settle_and_record" ? { ok: false, error: "rate_limited", message: "Too many checks right now." } : undefined));
    const s = await signed(b.run);
    await turn(s.messages, ok(), b.run);
    b.calls.length = 0;
    for (const words of ["What is the weather?", "Why?", "Is it recorded?", "Swap on the best route you found", "Try another seller"]) {
      const m2 = model("hang");
      const r2 = await turn([...s.messages, user(words)], m2.model, b.run);
      expect([b.calls, toolsOf(r2), m2.calls.length], words).toEqual([[], [], 1]);
    }
    // Settled after a purchase, and the swap refused: only words to go on open it, and those need no model.
    let busy = true;
    const c = tools("good", (name) => (name === "swap_card" && busy ? { ok: false, error: "rate_limited", message: "Too many checks right now." } : undefined));
    const t = await signed(c.run);
    await turn(t.messages, ok(), c.run);
    busy = false;
    c.calls.length = 0;
    for (const words of ["Why?", "What happened to my fee?"]) {
      const m3 = model("hang");
      const r3 = await turn([...t.messages, user(words)], m3.model, c.run);
      expect([c.calls, toolsOf(r3), m3.calls.length], words).toEqual([[], [], 1]);
    }
    const m4 = model("hang");
    expect([toolsOf(await turn([...t.messages, user("Try again")], m4.model, c.run)), m4.calls.length]).toEqual([["swap_card"], 0]);
  });

  it("asks a busy model once, though the client would try again by itself", async () => {
    const { run } = tools();
    const m = model("busy");
    const from = Date.now();
    await turn([user("Buy WETH with 5 USDC on Base.")], m.model, run, { modelWaitMs: 8_000, modelTotalMs: 9_000 });
    expect(m.calls).toHaveLength(1);
    expect(Date.now() - from).toBeLessThan(1_500);
  });
});

describe("after the person's signature", { timeout: 30_000 }, () => {
  it("settles, and opens the swap after a purchase, without the model", async () => {
    for (const outcome of ["good", "partial"] as const) {
      const { run } = tools(outcome);
      const { messages } = await signed(run);
      const m = model("hang");
      const reply = await turn(messages, m.model, run);
      expect(m.calls).toEqual([]);
      expect(toolsOf(reply)).toEqual(["settle_and_record", "swap_card"]);
      expect(textOf(reply)).toMatch(/^You signed the verdict\. The verdict is (buy|partial):/);
    }
  });

  it("stops after a refund: neither another sale nor a swap starts by itself", async () => {
    const { calls, run } = tools("bad");
    const { messages } = await signed(run);
    const m = model("hang");
    const reply = await turn(messages, m.model, run);
    expect(toolsOf(reply)).toEqual(["settle_and_record"]);
    expect(calls.some((c) => c === "next_seller" || c === "swap_card")).toBe(false);
    expect(textOf(reply)).toMatch(/Which way on/);
    // Nor when they say something else, however slow the model is.
    messages.push(user("Go on."));
    expect(toolsOf(await turn(messages, model("hang").model, run))).toEqual([]);
    expect(calls.some((c) => c === "next_seller" || c === "swap_card")).toBe(false);
    // Their own words open the way, with no model in it.
    messages.push(user("Swap on the best route you found"));
    const swapped = await turn(messages, m.model, run);
    expect(toolsOf(swapped)).toEqual(["swap_card"]);
    expect(m.calls).toEqual([]);
  });

  it("goes on to another seller when they say so, whatever the model does", async () => {
    const { run } = tools("bad");
    const { messages } = await signed(run);
    await turn(messages, ok(), run);
    messages.push(user("Try another seller"));
    const reply = await turn(messages, model("busy").model, run);
    expect(toolsOf(reply)).toEqual(["next_seller", "hsp_pay"]);
    expect(textOf(reply)).toMatch(/was picked by the block's hash\. The payment card is open/);
  });

  it("runs nothing on the server without a signature or payment the flow has", async () => {
    const { calls, run } = tools();
    const { messages, id } = await paid(run);
    // Reports for steps the flow is not at, or for another sale, and a payment the tools do not confirm.
    const before = messages.slice(0, 2);
    calls.length = 0;
    for (const report of [
      user("I signed the verdict.", { hsk: { step: "verdict", commitmentId: id, signature: `0x${"11".repeat(65)}` } }),
      user("I signed the verdict.", { hsk: { step: "verdict", commitmentId: "c_other", signature: `0x${"11".repeat(65)}` } }),
      user("I paid.", { hsk: { step: "payment", commitmentId: id, flowId: "f_other", state: { p: "stub1.p.f_other.0" } } }),
    ]) {
      const reply = await turn([...before, report], model("hang").model, run);
      expect(toolsOf(reply)).toEqual([]);
      expect(textOf(reply)).toBe(SLOW_LINE);
    }
    expect(calls).toEqual([]);
    // The assistant's own words, or a person's, are no signature.
    for (const text of ["I signed the verdict.", "Settle it", "Continue"]) expect(toolsOf(await turn([...before, user(text)], model("hang").model, run))).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("stops at a refusal, says it, and takes it up again when asked", async () => {
    let busy = true;
    const { calls, run } = tools("good", (name) => (name === "swap_card" && busy ? { ok: false, error: "rate_limited", message: "Too many checks right now. Try again in a minute." } : undefined));
    const { messages } = await signed(run);
    const reply = await turn(messages, model("hang").model, run);
    expect(toolsOf(reply)).toEqual(["settle_and_record", "swap_card"]);
    expect(textOf(reply)).toMatch(/Too many checks right now\. Try again in a minute\.$/);
    expect(calls.filter((c) => c === "swap_card")).toHaveLength(1);
    busy = false;
    messages.push(user("Try again"));
    const again = await turn(messages, model("hang").model, run);
    expect(toolsOf(again)).toEqual(["swap_card"]);
    expect(calls.filter((c) => c === "settle_and_record")).toHaveLength(1);
  });
});
