import { describe, expect, it } from "vitest";
import { modelView, SYSTEM } from "./chat-server";
import type { ToolAnswer, VerdictCard, VerdictKind } from "./types";
import { verdictWords } from "./verdict-words";

/*
  What the model says of a verdict is written here, from the tool's values: which verdict, how the fee should split,
  and, apart from it, whether the promise was kept.
*/

type Sold = { diffBps: number | null; judgedDiffBps: number | null; verdict?: string };
const card = (verdict: VerdictKind, sellerShareBps: number, promiseKept: boolean, sold: Sold = { diffBps: 0, judgedDiffBps: 0 }, hsp: "simulated" | "live" = "simulated", toleranceBps = 10) =>
  ({
    kind: "verdict",
    verdict,
    sellerShareBps,
    promiseKept,
    mode: { hsp, contracts: { settlement: "not_deployed", record177: "not_deployed" } },
    comparison: { toleranceBps, sold: { verdict: "best", ...sold }, rows: [{ sold: true, out: { raw: "5" } }] },
    badges: [],
  }) as unknown as VerdictCard;
/** The values each verdict really comes with. */
const BUY: Sold = { diffBps: 0, judgedDiffBps: 0 };
const PARTIAL: Sold = { diffBps: -18, judgedDiffBps: -8, verdict: "within_tolerance" };
const REFUND: Sold = { diffBps: -32, judgedDiffBps: -22, verdict: "worse" };

describe("the words for a verdict", () => {
  it("says which verdict it is, how the fee should split, how the route ranked, and whether the promise was kept", () => {
    const sim = "(simulated, so no fee moves).";
    const all: Array<[VerdictKind, number, boolean, Sold, string]> = [
      ["buy", 10_000, true, BUY, `The verdict is buy: the seller should get the whole fee ${sim} The route was the best of those checked. The promise was kept.`],
      ["buy", 10_000, true, { diffBps: -10, judgedDiffBps: 0 }, `The verdict is buy: the seller should get the whole fee ${sim} The route was 10 bps short of the best of those checked, inside what is allowed. The promise was kept.`],
      ["buy", 10_000, true, { diffBps: -2, judgedDiffBps: -2 }, `The verdict is buy: the seller should get the whole fee ${sim} The route was 2 bps short of the best of those checked, inside what is allowed. The promise was kept.`],
      ["partial", 8_400, true, PARTIAL, `The verdict is partial: the seller should get 84% of the fee and 16% should come back to you ${sim} The route was 18 bps short of the best of those checked; 8 bps of that count, inside the promised 10 bps. The promise was kept.`],
      ["partial", 8_400, true, { diffBps: -8, judgedDiffBps: -8 }, `The verdict is partial: the seller should get 84% of the fee and 16% should come back to you ${sim} The route was 8 bps short of the best of those checked, inside the promised 10 bps. The promise was kept.`],
      ["partial", 8_000, true, { diffBps: -10, judgedDiffBps: -10 }, `The verdict is partial: the seller should get 80% of the fee and 20% should come back to you ${sim} The route was 10 bps short of the best of those checked, inside the promised 10 bps. The promise was kept.`],
      // A refund of a promise that was kept: the rank is what is read as why.
      ["refund", 0, true, REFUND, `The verdict is refund: the whole fee should come back to you ${sim} The route was 32 bps short of the best of those checked; 22 bps of that count, more than the promised 10 bps. The promise was kept.`],
      ["refund", 0, true, { diffBps: -11, judgedDiffBps: -11 }, `The verdict is refund: the whole fee should come back to you ${sim} The route was 11 bps short of the best of those checked, more than the promised 10 bps. The promise was kept.`],
      // A broken promise, however the route ranked.
      ["refund", 0, false, BUY, `The verdict is refund: the whole fee should come back to you ${sim} The route was the best of those checked. The promise was broken.`],
      ["refund", 0, false, REFUND, `The verdict is refund: the whole fee should come back to you ${sim} The route was 32 bps short of the best of those checked. The promise was broken.`],
      ["refund", 0, false, { diffBps: null, judgedDiffBps: null, verdict: "reverted" }, `The verdict is refund: the whole fee should come back to you ${sim} The route reverted at that block. The promise was broken.`],
      ["refund", 0, false, { diffBps: -10_000, judgedDiffBps: null, verdict: "worse" }, `The verdict is refund: the whole fee should come back to you ${sim} The route was 10000 bps short of the best of those checked. The promise was broken.`],
    ];
    for (const [verdict, share, kept, sold, words] of all) expect(verdictWords(card(verdict, share, kept, sold))).toBe(words);
  });

  it("calls a route the best only when it gave the most", () => {
    for (const diffBps of [-1, -2, -9, -10, -12]) expect(verdictWords(card("buy", 10_000, true, { diffBps, judgedDiffBps: Math.min(0, diffBps + 10) }))).not.toMatch(/was the best/);
    expect(verdictWords(card("buy", 10_000, true, BUY))).toMatch(/was the best of those checked/);
  });

  it("says simulated only when it is, and never that anything happened", () => {
    for (const [verdict, share, sold] of [["buy", 10_000, BUY], ["partial", 8_400, PARTIAL], ["refund", 0, REFUND]] as const) {
      const live = verdictWords(card(verdict, share, true, sold, "live"))!;
      expect(live).not.toContain("simulated");
      expect(live).toContain("should");
      for (const words of [live, verdictWords(card(verdict, share, true, sold))!]) {
        expect(words).not.toMatch(/\b(was paid|came back|got|received|settled|recorded|refunded|because|so the promise|therefore)\b/);
        // The verdict, the rank and the promise are three sentences, none the reason for another.
        expect(words.split(". ")).toHaveLength(3);
      }
    }
    // Anything but a known mode is not called live.
    expect(verdictWords({ ...card("buy", 10_000, true), mode: undefined } as unknown as VerdictCard)).toBeNull();
  });

  it("says nothing of a verdict whose values do not go together", () => {
    for (const bad of [
      card("buy", 9_000, true),
      card("partial", 10_000, true),
      card("partial", 0, true),
      card("refund", 1, true),
      card("buy", 10_000, false),
      card("partial", 8_400, false, PARTIAL),
      card("partial", 84.5, true, PARTIAL),
      // A rank that is not this verdict's.
      card("buy", 10_000, true, PARTIAL),
      card("buy", 10_000, true, REFUND),
      card("partial", 8_400, true, BUY),
      card("partial", 8_400, true, REFUND),
      card("refund", 0, true, BUY),
      card("refund", 0, true, PARTIAL),
      card("refund", 0, true, { diffBps: null, judgedDiffBps: null, verdict: "reverted" }),
      // Judged worse than it was: the allowances only ever take from a shortfall.
      card("partial", 8_400, true, { diffBps: 0, judgedDiffBps: -8 }),
      card("refund", 0, true, { diffBps: 0, judgedDiffBps: -22 }),
      card("buy", 10_000, true, { diffBps: 0, judgedDiffBps: -2 }),
      card("refund", 0, true, { diffBps: -20, judgedDiffBps: -22 }),
      card("buy", 10_000, true, { diffBps: -1, judgedDiffBps: -2 }),
      card("buy", 10_000, true, { diffBps: 5, judgedDiffBps: 0 }),
      card("buy", 10_000, true, { diffBps: -0.5, judgedDiffBps: 0 }),
      card("partial", 8_400, true, PARTIAL, "simulated", 10.5),
      { ...card("buy", 10_000, true), comparison: undefined } as unknown as VerdictCard,
      card("partial", -1, true),
      card("maybe" as VerdictKind, 0, true),
      card("buy", "10000" as unknown as number, true),
      card("refund", 0, "yes" as unknown as boolean),
    ])
      expect(verdictWords(bad)).toBeNull();
  });

  it("gives the model those words and tells it to use them", () => {
    const view = modelView({ ok: true, card: card("partial", 8_400, true, PARTIAL) } as unknown as ToolAnswer, "verdict");
    expect(view.say).toBe(verdictWords(card("partial", 8_400, true, PARTIAL)));
    expect((view.say as string).length).toBeGreaterThan(0);
    expect(modelView({ ok: true, card: card("buy", 1, true) } as unknown as ToolAnswer, "verdict")).not.toHaveProperty("say");
    // Only a verdict carries them.
    for (const kind of ["seller_offers", "hsp_payment", "same_block_comparison", "settle_and_record", "swap_card"]) {
      expect(modelView({ ok: true, card: { ...card("partial", 8_400, true, PARTIAL), kind } } as unknown as ToolAnswer)).not.toHaveProperty("say");
    }
    expect(SYSTEM).toMatch(/say.*word for word/);
    expect(SYSTEM).toMatch(/never give one as the reason for the other/);
  });
});
