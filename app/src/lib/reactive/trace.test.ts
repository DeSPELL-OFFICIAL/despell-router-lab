import { describe, expect, it } from "vitest";
import { pairChanges, summarizeTook, tookBetween, tookText, type FeeLog, type MarkLog, type ReflexLog } from "./trace";

const A = `0x${"aa".repeat(32)}` as const;
const B = `0x${"bb".repeat(32)}` as const;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;

const fee = (n: number, block: bigint, over: Partial<FeeLog> = {}): FeeLog => ({ poolId: A, tx: tx(n), block, logIndex: 1, at: Number(block), atMs: null, oldFee: 500, newFee: 100_000, ...over });
const mark = (origin: number, n: number, block: bigint, over: Partial<MarkLog> = {}): MarkLog => ({ poolId: A, originTx: tx(origin), tx: tx(n), block, logIndex: 1, at: Number(block), atMs: null, kind: "marked", oldStatus: 0, newStatus: 2, ...over });
const reflex = (origin: number, n: number, block: bigint, over: Partial<ReflexLog> = {}): ReflexLog => ({ poolId: A, originTx: tx(origin), tx: tx(n), block, logIndex: 1, at: 0, atMs: null, ...over });

describe("pairing a change with its reaction and its mark", () => {
  it("pairs by pool and origin transaction, newest change first", () => {
    const out = pairChanges([fee(1, 100n), fee(2, 200n)], [reflex(2, 12, 9n), reflex(1, 11, 5n)], [mark(1, 21, 105n), mark(2, 22, 207n)]);
    expect(out.map((c) => [c.change.tx, c.detect?.tx, c.mark?.tx])).toEqual([
      [tx(2), tx(12), tx(22)],
      [tx(1), tx(11), tx(21)],
    ]);
    expect(out[0].took).toEqual({ blocks: 7, seconds: 7, precision: "s" });
  });

  it("a change with no mark yet has none, and no seconds", () => {
    const [c] = pairChanges([fee(1, 100n)], [], []);
    expect(c.mark).toBeNull();
    expect(c.detect).toBeNull();
    expect(c.took).toBeNull();
    expect(tookText(c.took)).toBe("not measured");
  });

  it("another pool's mark for the same transaction is not this pool's mark", () => {
    const [c] = pairChanges([fee(1, 100n)], [reflex(1, 11, 5n, { poolId: B })], [mark(1, 21, 105n, { poolId: B })]);
    expect(c.mark).toBeNull();
    expect(c.detect).toBeNull();
  });

  it("two changes of one pool in one transaction get one answer each, in log order", () => {
    const fees = [fee(1, 100n, { logIndex: 1 }), fee(1, 100n, { logIndex: 5, oldFee: 100_000, newFee: 500 })];
    const out = pairChanges(fees, [], [mark(1, 21, 104n), mark(1, 22, 106n, { kind: "kept" })]);
    expect(out[1].mark?.tx).toBe(tx(21));
    expect(out[0].mark?.tx).toBe(tx(22));
    const one = pairChanges(fees, [], [mark(1, 21, 104n)]);
    expect(one[1].mark?.tx).toBe(tx(21));
    expect(one[0].mark, "one mark is never shown as two answers").toBeNull();
  });

  it("a mark in an earlier block than the change is not its answer", () => {
    expect(pairChanges([fee(1, 100n)], [], [mark(1, 21, 99n)])[0].mark).toBeNull();
  });

  it("hash case does not matter", () => {
    const upper = `0x${"AB".repeat(32)}` as const;
    const [c] = pairChanges([fee(1, 100n, { tx: upper })], [], [mark(1, 21, 105n, { originTx: upper.toLowerCase() as typeof upper })]);
    expect(c.mark?.tx).toBe(tx(21));
  });
});

describe("seconds", () => {
  const at = (block: bigint, s: number | null, ms: number | null) => ({ tx: tx(1), block, logIndex: 0, at: s, atMs: ms });
  it("uses block milliseconds only when both ends have them", () => {
    expect(tookBetween(at(1n, 10, 10_400), at(7n, 11, 11_600))).toEqual({ blocks: 6, seconds: 1.2, precision: "ms" });
    expect(tookBetween(at(1n, 10, 10_400), at(7n, 11, null))).toEqual({ blocks: 6, seconds: 1, precision: "s" });
  });
  it("says when it is not measured, and never goes negative", () => {
    expect(tookBetween(at(1n, null, null), at(7n, 11, null))).toBeNull();
    expect(tookBetween(at(7n, 11, null), at(1n, 10, null))).toBeNull();
  });
  it("text states the precision", () => {
    expect(tookText({ blocks: 6, seconds: 1.2, precision: "ms" })).toBe("1.2 s · 6 blocks");
    expect(tookText({ blocks: 1, seconds: 1, precision: "s" })).toBe("1 s · 1 block (whole-second block times)");
  });
  it("summarises one precision at a time", () => {
    const c = (seconds: number, precision: "ms" | "s") => ({ took: { blocks: 1, seconds, precision } }) as never;
    expect(summarizeTook([c(1, "s"), c(1.2, "ms"), c(2.4, "ms")])).toEqual({ n: 2, median: 1.7999999999999998, min: 1.2, max: 2.4, precision: "ms" });
    expect(summarizeTook([c(3, "s")])).toEqual({ n: 1, median: 3, min: 3, max: 3, precision: "s" });
    expect(summarizeTook([])).toBeNull();
  });
});
