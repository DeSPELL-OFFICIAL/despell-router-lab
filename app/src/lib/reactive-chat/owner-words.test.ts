import { describe, expect, it } from "vitest";
import { pool, T } from "@/lib/reactive/fixture";
import { OUTCOMES, STEPS, testWait, type Outcome } from "@/lib/reactive/owner";
import { koTestWait, OUTCOME_KO, STEP_TITLE_KO, STEP_WHAT_KO } from "./owner-words";

describe("the owner's path in Korean", () => {
  it("names every step and every outcome", () => {
    for (const s of STEPS) expect(STEP_TITLE_KO[s] && STEP_WHAT_KO[s], s).toBeTruthy();
    for (const o of [...OUTCOMES, "Unknown" as Outcome]) expect(OUTCOME_KO[o], o).toBeTruthy();
  });

  it("waits exactly when the card waits", () => {
    const reported = pool(2, { change: 3, mark: { status: 2, markedAt: T - 10, change: 3 } });
    const unreported = pool(3, { change: 4, mark: { status: 2, markedAt: T - 10, change: 3 } });
    for (const p of [reported, unreported]) {
      for (const outcome of [...OUTCOMES, "Unknown" as Outcome]) {
        for (const retryAt of [null, T + 40, T - 1]) {
          const f = { preview: { outcome, retryAt, lossBps: 0 }, now: T };
          expect(koTestWait(f, p) === null, `${outcome} ${retryAt}`).toBe(testWait(f, p) === null);
        }
      }
      expect(koTestWait({ preview: null, now: T }, p)).not.toBeNull();
    }
    expect(koTestWait({ preview: { outcome: "NotStable", retryAt: T + 40, lossBps: 0 }, now: T }, reported)).toBe("조용한 시간이 40초 남았어요");
  });
});
