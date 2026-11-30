import { describe, expect, it } from "vitest";
import { flowState } from "./flow";

describe("flow restart", () => {
  for (const error of ["unknown_commitment", "commitment_expired", "state_expired", "state_invalid"]) {
    it(`opens a new promise again after ${error}`, () => {
      const s = flowState([
        { type: "tool", name: "seller_commitment", ok: true, commitmentId: "c_1" },
        { type: "tool", name: "hsp_pay", ok: false, commitmentId: "c_1", error },
      ]);
      expect(s.next).toContain("seller_commitment");
    });
  }

  it("does not restart on other refusals", () => {
    const s = flowState([
      { type: "tool", name: "seller_commitment", ok: true, commitmentId: "c_1" },
      { type: "tool", name: "hsp_pay", ok: false, commitmentId: "c_1", error: "hsp_unavailable" },
    ]);
    expect(s.next).toEqual(["hsp_pay"]);
  });
});
