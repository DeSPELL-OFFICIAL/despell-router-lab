import { describe, expect, it } from "vitest";
import { pairChanges, summarizeTook, tookBetween, tookText, type FeeLog, type MarkLog, type ReflexLog, type Where } from "./trace";

const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const A = H(0xaa);
const B = H(0xbb);
const where = (block: number, tx: number, over: Partial<Where> = {}): Where => ({ tx: H(tx), block: BigInt(block), logIndex: 0, at: 1_000 + block, atMs: null, ...over });
const fee = (poolId: typeof A, block: number, tx: number, change: number, over: Partial<Where> = {}): FeeLog => ({ ...where(block, tx, over), poolId, change, oldFee: 500, newFee: 100_000 });
const mark = (poolId: typeof A, block: number, tx: number, change: number, originTx: number, over: Partial<MarkLog> = {}): MarkLog => ({
  ...where(block, tx),
  poolId,
  change,
  originTx: H(originTx),
  kind: "marked",
  oldStatus: 0,
  newStatus: 2,
  reason: "fee_changed",
  ...over,
});
const reflex = (poolId: typeof A, tx: number, change: number, originTx: number): ReflexLog => ({ ...where(9, tx), poolId, change, originTx: H(originTx) });

describe("pairing a change with its reaction and its mark", () => {
  it("takes the same pool, change number and origin transaction", () => {
    const [second, first] = pairChanges(
      [fee(A, 10, 1, 1), fee(A, 20, 2, 2)],
      [reflex(A, 11, 2, 2), reflex(A, 12, 1, 1)],
      [mark(A, 26, 22, 2, 2), mark(A, 14, 21, 1, 1)],
    );
    expect([first.change.tx, first.detect?.tx, first.mark?.tx]).toEqual([H(1), H(12), H(21)]);
    expect([second.change.tx, second.detect?.tx, second.mark?.tx]).toEqual([H(2), H(11), H(22)]);
    expect(second.took).toEqual({ blocks: 6, seconds: 6, precision: "s" });
  });

  it("keeps two changes of one transaction apart, and two pools", () => {
    const changes = pairChanges([fee(A, 10, 1, 2), fee(A, 10, 1, 3, { logIndex: 1 }), fee(B, 10, 1, 2)], [], [mark(A, 16, 5, 3, 1), mark(A, 17, 6, 2, 1)]);
    expect(changes.map((c) => [c.poolId, c.change.change, c.mark?.tx ?? null])).toEqual([
      [A, 3, H(5)],
      [B, 2, null],
      [A, 2, H(6)],
    ]);
  });

  it("a mark for another change, another origin, or from before the change is not its mark", () => {
    const noMark = (m: MarkLog) => pairChanges([fee(A, 10, 1, 2)], [], [m])[0].mark;
    expect(noMark(mark(A, 16, 5, 1, 1))).toBeNull();
    expect(noMark(mark(A, 16, 5, 2, 9))).toBeNull();
    expect(noMark(mark(A, 9, 5, 2, 1))).toBeNull();
    expect(noMark(mark(A, 16, 5, 1, 0, { reason: "unreported_change" }))).toBeNull();
  });

  it("uses the first of two answers to one change", () => {
    const [c] = pairChanges([fee(A, 10, 1, 1)], [], [mark(A, 30, 8, 1, 1, { kind: "kept" }), mark(A, 16, 7, 1, 1)]);
    expect(c.mark?.tx).toBe(H(7));
  });
});

describe("time to mark", () => {
  it("uses block milliseconds when both ends have them, and says so", () => {
    const from = where(10, 1, { at: 100, atMs: 100_200 });
    const to = where(16, 2, { at: 101, atMs: 101_400 });
    expect(tookBetween(from, to)).toEqual({ blocks: 6, seconds: 1.2, precision: "ms" });
    expect(tookText(tookBetween(from, to))).toBe("1.2 s · 6 blocks");
    expect(tookText(tookBetween(from, { ...to, atMs: null }))).toBe("1 s · 6 blocks (whole-second block times)");
  });
  it("is not a number when it was not measured", () => {
    expect(tookBetween(where(10, 1, { at: null }), where(16, 2))).toBeNull();
    expect(tookBetween(where(16, 1), where(10, 2))).toBeNull();
    expect(tookText(null)).toBe("not measured");
    expect(summarizeTook(pairChanges([fee(A, 10, 1, 1)], [], []))).toBeNull();
  });
  it("summarises only measured gaps of one precision", () => {
    const ms = (change: number, gap: number) => pairChanges([fee(A, 10, change, change, { atMs: 10_000 })], [], [mark(A, 16, 50 + change, change, change, { atMs: 10_000 + gap })])[0];
    const s = pairChanges([fee(A, 10, 9, 9)], [], [mark(A, 99, 59, 9, 9)])[0];
    expect(summarizeTook([ms(1, 1_000), ms(2, 1_400), ms(3, 2_000), s])).toEqual({ n: 3, median: 1.4, min: 1, max: 2, precision: "ms" });
    expect(summarizeTook([s])).toEqual({ n: 1, median: 89, min: 89, max: 89, precision: "s" });
  });
});
