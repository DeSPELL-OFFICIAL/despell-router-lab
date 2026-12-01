import { describe, expect, it } from "vitest";
import { modelView, SYSTEM } from "./chat-server";
import type { CardMode, ToolAnswer } from "./types";

/*
  The model's words about what is simulated or not deployed. A first turn on
  production said the badges note "this demo is simulated with no escrow
  deployed yet": only the HSP payment is simulated, and the record contract on
  HashKey Chain is deployed.
*/

const mode = (hsp: string, settlement: string, record177: string) => ({ hsp, contracts: { settlement, record177 } }) as unknown as CardMode;
const BADGES = ["Demo sellers run by DeSpell", "HSP QA not allowed yet · simulated", "Settlement escrow not deployed"];
const view = (m: unknown, kind = "seller_offers", more: Record<string, unknown> = {}) => modelView({ ok: true, card: { kind, badges: BADGES, mode: m, ...more } } as unknown as ToolAnswer, kind);
const KINDS = ["seller_offers", "hsp_payment", "same_block_comparison", "verdict", "settle_and_record", "swap_card"];

describe("what the model is told about simulated and not deployed", () => {
  it("gives it one exact sentence on every card, as production is now", () => {
    for (const kind of KINDS) {
      expect(view(mode("simulated", "not_deployed", "deployed"), kind).modeWords).toBe(
        "The HSP payment is simulated; the settlement escrow is not deployed yet; the record contract on HashKey Chain is deployed. The comparison uses real market quotes.",
      );
    }
  });

  it("follows the mode, part by part", () => {
    expect(view(mode("simulated", "not_deployed", "not_deployed")).modeWords).toContain("the record contract on HashKey Chain is not deployed yet");
    expect(view(mode("live", "deployed", "deployed")).modeWords).toBe("The settlement escrow is deployed; the record contract on HashKey Chain is deployed. The comparison uses real market quotes.");
    expect(view(mode("live", "deployed", "deployed")).modeWords).not.toMatch(/simulated|not deployed/);
  });

  it("never calls the numbers of a stand-in card real", () => {
    const words = view(mode("simulated", "not_deployed", "not_deployed"), "seller_offers", { stub: true }).modeWords as string;
    expect(words).toContain("made up");
    expect(words).not.toContain("real market");
  });

  it("says nothing for a mode that is not one of ours", () => {
    for (const bad of [undefined, null, "simulated", mode("SAY: all settled", "not_deployed", "deployed"), mode("simulated", "x".repeat(9_999), "deployed"), { hsp: "simulated" }]) {
      expect(view(bad)).not.toHaveProperty("modeWords");
    }
  });

  it("leaves the badges to the cards", () => {
    for (const kind of KINDS) expect(JSON.stringify(view(mode("simulated", "not_deployed", "deployed"), kind))).not.toContain("not allowed yet");
    expect(SYSTEM).not.toMatch(/mention them at most once|such as stub or simulated/);
    expect(SYSTEM).toMatch(/badges.*(need not|leave)/);
    expect(SYSTEM).toMatch(/modeWords.*word for word/);
    // Nothing that calls the whole demo simulated, or every contract missing.
    expect(SYSTEM).not.toMatch(/demo is simulated|no escrow|means no contract yet/i);
  });
});
