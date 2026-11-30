import { describe, expect, it } from "vitest";
import { MEASURING_PER_MINUTE, takeMeasuringCall } from "./measuring-limit";

describe("shared measuring counter", () => {
  it("counts every quote-and-simulate tool against one budget, and leaves the others alone", () => {
    const names = ["seller_commitment", "verify_best_execution", "verdict", "swap_card"];
    for (let i = 0; i < MEASURING_PER_MINUTE; i++) expect(takeMeasuringCall(names[i % names.length])).toBe(true);
    for (const n of names) expect(takeMeasuringCall(n)).toBe(false);
    expect(takeMeasuringCall("hsp_status")).toBe(true);
    expect(takeMeasuringCall("hsp_pay")).toBe(true);
  });
});
