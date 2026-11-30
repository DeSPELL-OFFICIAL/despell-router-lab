import { describe, expect, it } from "vitest";
import { MEASURING_PER_MINUTE, takeMeasuringCall } from "./measuring-limit";

describe("shared measuring counter", () => {
  it("counts every quote-and-simulate tool against one budget, and leaves the others alone", () => {
    const names = ["seller_offers", "next_seller", "verify_best_execution", "verdict", "swap_card"];
    for (let i = 0; i < MEASURING_PER_MINUTE; i++) expect(takeMeasuringCall(names[i % names.length])).toBe(true);
    for (const n of names) expect(takeMeasuringCall(n)).toBe(false);
    expect(takeMeasuringCall("hsp_status")).toBe(true);
    expect(takeMeasuringCall("hsp_pay")).toBe(true);
  });

  it("lets the public route use only its share, never the chat's rest", async () => {
    // A fresh module, so the counters start at zero.
    const { vi } = await import("vitest");
    vi.resetModules();
    const m = await import("./measuring-limit");
    for (let i = 0; i < m.PUBLIC_MEASURING_PER_MINUTE; i++) expect(m.takeMeasuringCall("verdict", "public")).toBe(true);
    expect(m.takeMeasuringCall("verdict", "public")).toBe(false);
    for (let i = 0; i < m.MEASURING_PER_MINUTE - m.PUBLIC_MEASURING_PER_MINUTE; i++) expect(m.takeMeasuringCall("verdict", "chat")).toBe(true);
    expect(m.takeMeasuringCall("verdict", "chat")).toBe(false);
  });
});
