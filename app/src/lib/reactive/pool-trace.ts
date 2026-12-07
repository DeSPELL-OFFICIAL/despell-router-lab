import type { Address, Hex } from "viem";
import { feeLogs, markLogs, reflexLogs, reopenLogs, type GetLogs, type RawLog } from "./history";
import type { Platform } from "./platform";
import { pairChanges, type Change, type ReopenLog } from "./trace";

/*
  One pool's recent changes, with what answered each: read for the owner's
  path and for the pools a quote leaves out. Recent means the last window of
  blocks one request may ask for; `from` says how far back that is, and
  nothing is claimed about earlier.
*/

export type PoolTrace = {
  poolId: Hex;
  /** Newest first. */
  changes: Change[];
  reopens: ReopenLog[];
  from: bigint;
  head: bigint;
  /** Whether Lasna's reactions could be read. */
  lasna: boolean;
};

export type TraceSource = {
  base: { getLogs: (q: { address: Address[]; topics: (Hex | null)[]; fromBlock: bigint; toBlock: bigint }) => Promise<RawLog[]>; head: () => Promise<bigint>; window: bigint };
  lasna: { getLogs: GetLogs; head: () => Promise<bigint>; window: bigint };
};

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function readPoolTrace(src: TraceSource, p: Platform, poolId: Hex): Promise<PoolTrace> {
  const head = await src.base.head();
  const from = head - src.base.window > p.fromBlock ? head - src.base.window : p.fromBlock;
  const [logs, reflexes] = await Promise.all([
    src.base.getLogs({ address: [p.hook, p.guard, p.tester], topics: [null, poolId], fromBlock: from, toBlock: head }),
    src.lasna
      .head()
      .then((lh) => src.lasna.getLogs({ address: p.reflex, topics: [null, poolId], fromBlock: lh - src.lasna.window > p.lasnaFromBlock ? lh - src.lasna.window : p.lasnaFromBlock, toBlock: lh }))
      .catch(() => null),
  ]);
  const of = (a: Address) => logs.filter((l) => !l.removed && sameAddress(l.address, a));
  return {
    poolId,
    changes: pairChanges(feeLogs(of(p.hook)), reflexes ? reflexLogs(reflexes) : [], markLogs(of(p.guard))),
    reopens: reopenLogs(of(p.guard), of(p.tester)),
    from,
    head,
    lasna: reflexes !== null,
  };
}

/** Whether the pool has passed the test: true when a tested reopening is in the trace, false when the trace covers its whole life without one, null otherwise. */
export function passedOnce(trace: PoolTrace | null, openedAtBlock: bigint): boolean | null {
  if (!trace) return null;
  if (trace.reopens.some((r) => r.tested)) return true;
  return openedAtBlock >= trace.from ? false : null;
}

/** The change behind the mark in force (by its transaction), or the newest change when there is none yet. */
export function changeFor(trace: PoolTrace | null, originTx: Hex | null): Change | null {
  if (!trace) return null;
  if (originTx) return trace.changes.find((c) => sameAddress(c.change.tx, originTx)) ?? null;
  return trace.changes[0] ?? null;
}

/**
 * Whether the pool's logs, read on their own clock, have not caught up with the change the board already shows
 * (`boardChange`, the hook's number for its newest change). Then the newest change among them is an older one, and
 * showing it in the newest one's place gives the wrong change and the wrong time. False when a specific change is asked
 * for, when nothing is known to compare with, and when no change was read at all (that says how far back was read).
 */
export function traceBehind(trace: PoolTrace | null, originTx: Hex | null, boardChange: number | null): boolean {
  if (!trace || originTx || boardChange === null) return false;
  const newest = trace.changes[0];
  return newest !== undefined && newest.change.change < boardChange;
}
