import type { Hex } from "viem";

/*
  One pool change and what answered it: the change on Base Sepolia, the
  reaction on Reactive Lasna, the mark on Base Sepolia. Pure: it pairs logs
  that were read elsewhere (the live page, the proof page's server read).

  Seconds are only ever the gap between two Base Sepolia blocks. Lasna keeps
  its own clock, so its block is listed and never timed. Base Sepolia block
  timestamps are whole seconds; a node that also reports the block's
  milliseconds gives a finer gap. A gap that was not measured is null, never
  a number.
*/

export type Where = {
  tx: Hex;
  block: bigint;
  logIndex: number;
  /** Unix seconds of the block; null when the log did not carry it. */
  at: number | null;
  /** Unix milliseconds of the block, when the node reports them. */
  atMs: number | null;
};

export type FeeLog = Where & { poolId: Hex; oldFee: number; newFee: number };
export type MarkLog = Where & { poolId: Hex; originTx: Hex; kind: "marked" | "kept"; oldStatus: number; newStatus: number };
export type ReflexLog = Where & { poolId: Hex; originTx: Hex };
export type ReopenLog = Where & { poolId: Hex; oldStatus: number };

export type Took = {
  blocks: number;
  seconds: number;
  /** "ms": from block milliseconds. "s": from whole-second block times, so the true gap is within a second of it. */
  precision: "ms" | "s";
};

export type Change = {
  poolId: Hex;
  change: FeeLog;
  /** Null: no such log among those read. */
  detect: ReflexLog | null;
  mark: MarkLog | null;
  took: Took | null;
};

const same = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();

export function tookBetween(from: Where, to: Where): Took | null {
  const blocks = Number(to.block - from.block);
  if (blocks < 0) return null;
  if (from.atMs !== null && to.atMs !== null) return { blocks, seconds: (to.atMs - from.atMs) / 1000, precision: "ms" };
  if (from.at !== null && to.at !== null) return { blocks, seconds: to.at - from.at, precision: "s" };
  return null;
}

/** "1.2 s · 6 blocks" from milliseconds, "1 s · 6 blocks (whole-second block times)" otherwise. */
export function tookText(took: Took | null): string {
  if (!took) return "not measured";
  const blocks = `${took.blocks} block${took.blocks === 1 ? "" : "s"}`;
  return took.precision === "ms" ? `${took.seconds.toFixed(1)} s · ${blocks}` : `${took.seconds} s · ${blocks} (whole-second block times)`;
}

/**
 * Pairs every fee change with its reaction and its mark, by pool and origin transaction. A transaction that changes the
 * same pool's fee twice is paired in log order: first change, first answer.
 */
export function pairChanges(fees: readonly FeeLog[], reflexes: readonly ReflexLog[], marks: readonly MarkLog[]): Change[] {
  const usedReflex = new Set<ReflexLog>();
  const usedMark = new Set<MarkLog>();
  const inOrder = <T extends Where>(logs: readonly T[]) => [...logs].sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
  const reflexesInOrder = inOrder(reflexes);
  const marksInOrder = inOrder(marks);
  const changes = inOrder(fees).map((change): Change => {
    const detect = reflexesInOrder.find((r) => !usedReflex.has(r) && same(r.poolId, change.poolId) && same(r.originTx, change.tx)) ?? null;
    if (detect) usedReflex.add(detect);
    const mark = marksInOrder.find((m) => !usedMark.has(m) && same(m.poolId, change.poolId) && same(m.originTx, change.tx) && m.block >= change.block) ?? null;
    if (mark) usedMark.add(mark);
    return { poolId: change.poolId, change, detect, mark, took: mark ? tookBetween(change, mark) : null };
  });
  return changes.reverse();
}

export type TookSummary = { n: number; median: number; min: number; max: number; precision: "ms" | "s" } | null;

/** The measured gaps' median and range. Only gaps of one precision are summarised together; "ms" wins when there are any. */
export function summarizeTook(changes: readonly Change[]): TookSummary {
  const ms = changes.flatMap((c) => (c.took?.precision === "ms" ? [c.took.seconds] : []));
  const s = changes.flatMap((c) => (c.took?.precision === "s" ? [c.took.seconds] : []));
  const precision = ms.length > 0 ? "ms" : "s";
  const xs = (precision === "ms" ? ms : s).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = Math.floor(xs.length / 2);
  return { n: xs.length, median: xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2, min: xs[0], max: xs[xs.length - 1], precision };
}
