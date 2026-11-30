import { describe, expect, it } from "vitest";
import { modelView, SYSTEM } from "./chat-server";
import { refusalText } from "./refusals";
import type { ToolAnswer } from "./types";

/*
  What the person reads when a step is refused, and what the model is told: before payment, that nothing was paid;
  after it, never that.
*/

const no = (error: string, message = "Vendor SECRET said no") => ({ ok: false, error, message }) as ToolAnswer;
const BEFORE = ["not_enough_candidates", "no_vendor_quotes", "commitment_too_large"];

describe("refused steps", () => {
  it("says before payment that the offer could not be checked honestly and nothing was paid", () => {
    for (const error of BEFORE) {
      const text = refusalText("seller_offers", no(error));
      expect(text).toMatch(/honestly/);
      expect(text).toMatch(/Nothing was paid/);
      expect(text).not.toContain("SECRET");
      // The same words for the model, so it cannot make up another reason.
      expect(modelView(no(error), "seller_offers")).toEqual({ ok: false, error, message: text });
    }
  });

  it("says of the next seller only that nothing more was paid: the sale before it was", () => {
    for (const error of BEFORE) {
      const text = refusalText("next_seller", no(error));
      expect(text).toMatch(/Nothing more was paid/);
      expect(text).not.toMatch(/Nothing was paid/);
    }
  });

  it("never says nothing was paid once the fee is paid", () => {
    for (const tool of ["verify_best_execution", "verdict", "settle_and_record", "swap_card"] as const) {
      for (const error of [...BEFORE, "simulation_unavailable"]) expect(refusalText(tool, no(error))).not.toMatch(/nothing (more )?was paid/i);
    }
    for (const tool of ["verify_best_execution", "verdict"] as const) {
      const text = refusalText(tool, no("simulation_unavailable"));
      expect(text).toMatch(/same routes/);
      expect(text).toMatch(/same block/);
      // What becomes of the fee if it never can be: no verdict, and the escrow's own way back, which a simulated fee never needs.
      expect(text).toMatch(/no verdict/);
      expect(text).toMatch(/escrow.*one-day.*anyone can have it returned to you/);
      expect(text).toMatch(/simulated fee never moved/);
      expect((modelView(no("simulation_unavailable"), tool).message as string).endsWith(text.slice(-20))).toBe(true);
      expect(text).not.toContain("SECRET");
    }
  });

  it("says a paid sale that cannot be compared as the tools say it, whole, and shows the model none of its rows", () => {
    const message = `The promise was kept, but fewer than three routes gave something. ${"w".repeat(150)} Without a verdict, anyone can return the fee to the buyer after the escrow's deadline.`;
    const a = { ok: false, error: "not_enough_candidates", message, uncompared: { rows: [{ vendor: "SECRET" }] } } as unknown as ToolAnswer;
    // That sale has no comparison to go on from: the way on is a new request, not the next seller.
    for (const [tool, error] of [["verify_best_execution", "not_enough_candidates"], ["verdict", "not_enough_candidates"], ["verdict", "no_best_route"]] as const) {
      const text = refusalText(tool, { ...a, error } as ToolAnswer);
      expect(text.startsWith(message)).toBe(true);
      expect(text).toMatch(/anyone can return the fee to the buyer after the escrow's deadline/);
      expect(text).toMatch(/start again with a new request.*any of them may be picked, the same one too/);
      expect(text).not.toMatch(/next seller|another seller/);
      expect(modelView({ ...a, error } as ToolAnswer, tool)).toEqual({ ok: false, error, message: text });
    }
  });

  it("passes any other refusal on as the tools say it, capped for the model", () => {
    expect(refusalText("seller_offers", no("amount_out_of_range", "Between 1 and 100 USDC."))).toBe("Between 1 and 100 USDC.");
    expect((modelView(no("x", "m".repeat(5_000)), "hsp_pay").message as string).length).toBeLessThanOrEqual(240);
    expect(SYSTEM).toContain("refused");
  });
});
