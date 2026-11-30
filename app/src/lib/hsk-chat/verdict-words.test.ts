import { describe, expect, it } from "vitest";
import { modelView, SYSTEM } from "./chat-server";
import type { ToolAnswer, VerdictCard, VerdictKind } from "./types";
import { verdictWords } from "./verdict-words";

/*
  What the model says of a verdict is written here, from the tool's values: which verdict, how the fee should split,
  and, apart from it, whether the promise was kept.
*/

const card = (verdict: VerdictKind, sellerShareBps: number, promiseKept: boolean, hsp: "simulated" | "live" = "simulated") =>
  ({ kind: "verdict", verdict, sellerShareBps, promiseKept, mode: { hsp, contracts: { settlement: "not_deployed", record177: "not_deployed" } }, badges: [] }) as unknown as VerdictCard;

describe("the words for a verdict", () => {
  it("says which verdict it is and how the fee should split, for each verdict and for a kept or a broken promise", () => {
    const all: Array<[VerdictKind, number, boolean, string]> = [
      ["buy", 10_000, true, "The verdict is buy: the seller should get the whole fee (simulated, so no fee moves). The promise was kept."],
      ["partial", 8_400, true, "The verdict is partial: the seller should get 84% of the fee and 16% should come back to you (simulated, so no fee moves). The promise was kept."],
      ["partial", 9_999, true, "The verdict is partial: the seller should get 99.99% of the fee and 0.01% should come back to you (simulated, so no fee moves). The promise was kept."],
      ["partial", 1, true, "The verdict is partial: the seller should get 0.01% of the fee and 99.99% should come back to you (simulated, so no fee moves). The promise was kept."],
      ["refund", 0, true, "The verdict is refund: the whole fee should come back to you (simulated, so no fee moves). The promise was kept."],
      ["refund", 0, false, "The verdict is refund: the whole fee should come back to you (simulated, so no fee moves). The promise was broken."],
    ];
    for (const [verdict, share, kept, words] of all) expect(verdictWords(card(verdict, share, kept))).toBe(words);
  });

  it("says simulated only when it is, and never that anything happened", () => {
    for (const [verdict, share] of [["buy", 10_000], ["partial", 8_400], ["refund", 0]] as const) {
      const live = verdictWords(card(verdict, share, true, "live"))!;
      expect(live).not.toContain("simulated");
      expect(live).toContain("should");
      for (const words of [live, verdictWords(card(verdict, share, true))!]) {
        expect(words).not.toMatch(/\b(was paid|came back|got|received|settled|recorded|refunded|because|so the promise|therefore)\b/);
        // The verdict and the promise are two sentences, neither the reason for the other.
        expect(words.split(". ")).toHaveLength(2);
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
      card("partial", 8_400, false),
      card("partial", 84.5, true),
      card("partial", -1, true),
      card("maybe" as VerdictKind, 0, true),
      card("buy", "10000" as unknown as number, true),
      card("refund", 0, "yes" as unknown as boolean),
    ])
      expect(verdictWords(bad)).toBeNull();
  });

  it("gives the model those words and tells it to use them", () => {
    const view = modelView({ ok: true, card: card("partial", 8_400, true) } as unknown as ToolAnswer, "verdict");
    expect(view.say).toBe(verdictWords(card("partial", 8_400, true)));
    expect(modelView({ ok: true, card: card("buy", 1, true) } as unknown as ToolAnswer, "verdict")).not.toHaveProperty("say");
    // Only a verdict carries them.
    for (const kind of ["seller_offers", "hsp_payment", "same_block_comparison", "settle_and_record", "swap_card"]) {
      expect(modelView({ ok: true, card: { ...card("partial", 8_400, true), kind } } as unknown as ToolAnswer)).not.toHaveProperty("say");
    }
    expect(SYSTEM).toMatch(/say.*word for word/);
    expect(SYSTEM).toMatch(/never give one as the reason for the other/);
  });
});
