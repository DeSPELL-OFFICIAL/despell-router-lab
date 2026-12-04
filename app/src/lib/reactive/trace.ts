import { hexToString, type Address, type Hex } from "viem";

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

/** A pool's fee was set; `change` counts the pool's changes from 1, its opening. */
export type FeeLog = Where & { poolId: Hex; change: number; oldFee: number; newFee: number };
export type MarkLog = Where & { poolId: Hex; change: number; originTx: Hex; kind: "marked" | "kept"; oldStatus: number; newStatus: number; reason: string };
export type ReflexLog = Where & { poolId: Hex; change: number; originTx: Hex };
export type ReopenLog = Where & { poolId: Hex; change: number; oldStatus: number; tested: boolean; by: Address; lossBps: number | null };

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

/** What goes under a gap already shown in seconds: its blocks, and how precise the seconds are. */
export function tookDetail(took: Took | null): string {
  if (!took) return "not measured";
  const blocks = `${took.blocks} block${took.blocks === 1 ? "" : "s"}`;
  return took.precision === "ms" ? `${blocks} · block milliseconds` : `${blocks} · whole-second block times`;
}

/** Reason of a mark that nobody's callback wrote: PoolTester.flagUnreported. */
export const UNREPORTED = "unreported_change";

/** PoolGuard's reason as text: right-padded ASCII in a bytes32, "" when there is none. */
export const reasonText = (reason: Hex) => hexToString(reason).replace(/\0+$/u, "");

const inOrder = <T extends Where>(logs: readonly T[]) => [...logs].sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));

/**
 * Pairs every fee change with its reaction and its mark: the same pool, the same change number, and the change's own
 * transaction as the origin. Newest change first. A second answer to the same change is not used.
 */
export function pairChanges(fees: readonly FeeLog[], reflexes: readonly ReflexLog[], marks: readonly MarkLog[]): Change[] {
  const answers = (log: { poolId: Hex; change: number; originTx: Hex }, f: FeeLog) => same(log.poolId, f.poolId) && log.change === f.change && same(log.originTx, f.tx);
  const reflexesInOrder = inOrder(reflexes);
  const marksInOrder = inOrder(marks);
  return inOrder(fees)
    .map((change): Change => {
      const detect = reflexesInOrder.find((r) => answers(r, change)) ?? null;
      const mark = marksInOrder.find((m) => answers(m, change) && m.block >= change.block) ?? null;
      return { poolId: change.poolId, change, detect, mark, took: mark ? tookBetween(change, mark) : null };
    })
    .reverse();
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
