import { describe, expect, it } from "vitest";
import { closingText, withClosing, type Result } from "./closing";
import type { OffersCard, VerdictCard } from "./types";
import type { UIMessageChunk } from "ai";

/*
  How an answer after the verdict's signature ends: our words, from the tool's answers, never the model's.
*/

const verdict = (v: "buy" | "partial" | "refund" = "refund") =>
  ({
    kind: "verdict",
    verdict: v,
    sellerShareBps: v === "buy" ? 10_000 : v === "partial" ? 8_400 : 0,
    promiseKept: true,
    mode: { hsp: "simulated", contracts: {} },
    comparison: { toleranceBps: 10, sold: { verdict: "best", diffBps: v === "buy" ? 0 : v === "partial" ? -8 : -32, judgedDiffBps: v === "buy" ? 0 : v === "partial" ? -8 : -22 } },
  }) as unknown as VerdictCard;
const offers = (...status: string[]) => ({ offers: status.map((s) => ({ status: s })) }) as unknown as OffersCard;
const settle = (settleStatus: string, recordStatus: string): Result => ({ name: "settle_and_record", output: { ok: true, card: { kind: "settle_and_record", settle: { status: settleStatus }, record: { status: recordStatus } } } as never });
const swap = (status: string): Result => ({ name: "swap_card", output: { ok: true, card: { kind: "swap_card", simulation: { status } } } as never });
const no = (name: string, error: string, message = "TOOL MESSAGE"): Result => ({ name, output: { ok: false, error, message } as never });
const OPEN = offers("chosen", "open", "refunded");

describe("how an answer after the signature ends", () => {
  it("says the verdict, the rank, the promise, what has not happened, and what is next", () => {
    expect(closingText([settle("simulated", "ready"), swap("passed")], verdict("buy"), OPEN)).toBe(
      "You signed the verdict. The verdict is buy: the seller should get the whole fee (simulated, so no fee moves). The route was the best of those checked. The promise was kept. " +
        "Nothing was settled: the payment is simulated. Nothing is recorded on HashKey Chain yet: the record is ready for you to send from its card. The swap card is open: nothing is swapped until you sign it in your wallet.",
    );
    const partial = closingText([settle("simulated", "not_deployed"), swap("failed")], verdict("partial"), OPEN)!;
    expect(partial).toContain("84% of the fee");
    expect(partial).toContain("8 bps short of the best of those checked, inside the promised 10 bps.");
    expect(partial).toContain("Nothing is recorded on HashKey Chain: the record contract is not deployed.");
    expect(partial).toMatch(/simulation did not pass, so its button stays off\.$/);
  });

  it("asks which way on after a refund, and only for the ways there are", () => {
    const text = closingText([settle("simulated", "ready")], verdict(), OPEN)!;
    expect(text).toContain("32 bps short of the best of those checked; 22 bps of that count, more than the promised 10 bps.");
    expect(text).toMatch(/Which way on: swap on the best other route found in the check, or try another seller\?$/);
    const none = closingText([settle("simulated", "ready")], verdict(), offers("chosen", "refunded", "no_offer"))!;
    expect(none).toMatch(/No other seller is left: you can swap on the best other route found in the check\.$/);
    expect(none).not.toContain("try another seller");
    expect(closingText([settle("simulated", "ready")], verdict(), null)).not.toContain("try another seller");
    for (const v of ["buy", "partial"] as const) expect(closingText([settle("simulated", "ready")], verdict(v), OPEN)).not.toMatch(/Which way on|another seller/);
  });

  it("says ready is not done, for each state a settlement and a record can be in", () => {
    const say = (s: string, r: string) => closingText([settle(s, r)], verdict(), OPEN)!;
    expect(say("ready", "waiting_settlement")).toContain("Nothing is settled yet: the settlement is ready for you to send. Nothing is recorded on HashKey Chain yet: the record waits for the settlement.");
    expect(say("not_deployed", "not_deployed")).toContain("Nothing was settled: the settlement contract is not deployed.");
    // A state it does not know is not called done or ready.
    expect(say("odd", "odd")).toContain("Nothing is settled or recorded by this card alone.");
    for (const s of ["simulated", "ready", "not_deployed", "odd"]) for (const r of ["ready", "waiting_settlement", "not_deployed", "odd"]) expect(say(s, r)).not.toMatch(/was recorded|(?<!Nothing )is recorded|came back|fee moved|has been|because/);
  });

  it("says only the swap in the answer that opens it later: what was sent since is not known here", () => {
    const text = closingText([swap("passed")], verdict(), OPEN)!;
    expect(text).toContain("The verdict is refund");
    expect(text).not.toMatch(/You signed|settled|recorded/);
  });

  it("ends on a refusal with the refusal's own words", () => {
    expect(closingText([no("settle_and_record", "bad_signature", "The verdict signature is not from the payer.")], verdict(), OPEN)).toBe("The verdict signature is not from the payer.");
    expect(closingText([settle("simulated", "ready"), no("swap_card", "rate_limited", "Too many checks right now.")], verdict("buy"), OPEN)).toMatch(/Too many checks right now\.$/);
    // Long words from a tool are not passed on whole.
    expect(closingText([no("settle_and_record", "x", "m".repeat(5_000))], verdict(), OPEN)!.length).toBeLessThanOrEqual(400);
  });

  it("leaves the verdict to its card when its values do not go together, and closes nothing else", () => {
    const odd = { ...verdict(), sellerShareBps: 5 } as VerdictCard;
    expect(closingText([settle("simulated", "ready")], odd, OPEN)).toMatch(/^You signed the verdict\. Its values are on its card\. Nothing was settled/);
    expect(closingText([settle("simulated", "ready")], null, OPEN)).toMatch(/^You signed the verdict\. Its values are on its card\./);
    for (const r of [[], [{ name: "next_seller", output: { ok: true } as never }], [{ name: "verdict", output: { ok: true } as never }]] as Result[][]) expect(closingText(r, verdict(), OPEN)).toBeNull();
  });
});

describe("the stream of such an answer", () => {
  const run = async (chunks: UIMessageChunk[], own: boolean, close: (r: Result[]) => string | null) => {
    const stream = new ReadableStream<UIMessageChunk>({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } }).pipeThrough(withClosing(own, close));
    const out: UIMessageChunk[] = [];
    for await (const x of stream as unknown as AsyncIterable<UIMessageChunk>) out.push(x);
    return out;
  };
  const text = (id: string, delta: string) => [{ type: "text-start", id }, { type: "text-delta", id, delta }, { type: "text-end", id }] as UIMessageChunk[];
  const tool = (name: string, output: unknown) => [{ type: "tool-input-available", toolCallId: name, toolName: name, input: {} }, { type: "tool-output-available", toolCallId: name, output }] as UIMessageChunk[];
  const words = (chunks: UIMessageChunk[]) => chunks.filter((c) => c.type === "text-delta").map((c) => (c as { delta: string }).delta);
  const answer = [{ type: "start" }, { type: "start-step" }, ...text("a", "MODEL BEFORE"), ...tool("settle_and_record", { ok: true }), { type: "finish-step" }, { type: "start-step" }, ...text("b", "MODEL AFTER"), { type: "finish-step" }, { type: "finish" }] as UIMessageChunk[];

  it("drops the model's words and ends on ours, after every tool and before the end", async () => {
    let seen: Result[] = [];
    const out = await run(answer, true, (r) => ((seen = r), "OURS"));
    expect(seen).toEqual([{ name: "settle_and_record", output: { ok: true } }]);
    expect(words(out)).toEqual(["OURS"]);
    expect(out.at(-1)).toEqual({ type: "finish" });
    // In a step of its own, so the conversation reads it after the tool.
    const types = out.map((c) => c.type);
    expect(types.slice(types.lastIndexOf("start-step"))).toEqual(["start-step", "text-start", "text-delta", "text-end", "finish-step", "finish"]);
    expect(types.indexOf("tool-output-available")).toBeLessThan(types.indexOf("text-start"));
  });

  it("gives the model's words back when there is nothing of ours to say, rather than nothing", async () => {
    expect(words(await run(answer, true, () => null))).toEqual(["MODEL BEFORE", "MODEL AFTER"]);
  });

  it("leaves a free answer as it is, and adds ours after it only when a closing tool ran", async () => {
    expect(await run(answer, false, () => null)).toEqual(answer);
    expect(words(await run(answer, false, () => "OURS"))).toEqual(["MODEL BEFORE", "MODEL AFTER", "OURS"]);
  });

  it("adds nothing to an answer that was stopped", async () => {
    expect(words(await run([...answer.slice(0, -1), { type: "abort" } as UIMessageChunk], true, () => "OURS"))).toEqual([]);
  });
});
