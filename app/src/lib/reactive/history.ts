import { decodeEventLog, encodeEventTopics, hexToString, type Abi, type Address, type Hex } from "viem";
import { guardEvents, hookAbi, reflexEvents, testerAbi } from "./abi";
import { pairChanges, type Change, type FeeLog, type MarkLog, type ReflexLog, type ReopenLog, type Where } from "./trace";

/*
  The platform's whole history, read from the chains' logs: every fee change
  (a pool's opening is its first), the reaction on Lasna, the mark on Base
  Sepolia, and every reopening. Read only.

  Logs come in block windows the public RPCs accept. A window that cannot be
  read makes the history "partial", and the page says which part it lacks;
  it is never shown as complete.
*/

/** One raw log as eth_getLogs returns it (numbers as hex), with the block time fields some nodes add. */
export type RawLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  blockTimestamp?: Hex;
  blockTimestampMs?: Hex;
  removed?: boolean;
};

export type LogQuery = { address: Address; topics: (Hex | Hex[] | null)[]; fromBlock: bigint; toBlock: bigint };
export type GetLogs = (q: LogQuery) => Promise<RawLog[]>;

export type Reopen = ReopenLog & { tested: { lossBps: number; caller: Address } | null };

export type History = {
  changes: Change[];
  reopens: Reopen[];
  /** Highest block read on each chain. */
  head: { base: bigint; lasna: bigint | null };
  /** What could not be read; empty when everything was. */
  gaps: string[];
};

const hexNum = (h: Hex | undefined) => (h === undefined ? null : Number(BigInt(h)));

export function whereOf(log: RawLog): Where {
  return {
    tx: log.transactionHash,
    block: BigInt(log.blockNumber),
    logIndex: hexNum(log.logIndex) ?? 0,
    at: hexNum(log.blockTimestamp),
    atMs: hexNum(log.blockTimestampMs),
  };
}

/** Block windows of at most `size` blocks covering [from, to]. */
export function windows(from: bigint, to: bigint, size: bigint): [bigint, bigint][] {
  const out: [bigint, bigint][] = [];
  for (let start = from; start <= to; start += size) out.push([start, start + size - 1n > to ? to : start + size - 1n]);
  return out;
}

/** Reads all logs of `address` with these topics over [from, to], window by window, a few at a time. */
export async function readLogs(getLogs: GetLogs, q: Omit<LogQuery, "fromBlock" | "toBlock">, from: bigint, to: bigint, size: bigint, parallel = 4): Promise<RawLog[]> {
  const ws = windows(from, to, size);
  const out: RawLog[][] = new Array(ws.length);
  for (let i = 0; i < ws.length; i += parallel) {
    const batch = ws.slice(i, i + parallel);
    const got = await Promise.all(batch.map(([fromBlock, toBlock]) => getLogs({ ...q, fromBlock, toBlock })));
    got.forEach((logs, j) => {
      out[i + j] = logs;
    });
  }
  return out.flat().filter((l) => !l.removed);
}

const topic = (abi: Abi, eventName: string) => encodeEventTopics({ abi, eventName } as never)[0] as Hex;

function decode<T>(abi: Abi, log: RawLog): T | null {
  try {
    return decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] }) as T;
  } catch {
    return null;
  }
}

export function feeLogs(logs: readonly RawLog[]): FeeLog[] {
  return logs.flatMap((log) => {
    const ev = decode<{ eventName: string; args: { poolId: Hex; oldFee: number; newFee: number } }>(hookAbi, log);
    return ev?.eventName === "FeeUpdated" ? [{ ...whereOf(log), poolId: ev.args.poolId, oldFee: ev.args.oldFee, newFee: ev.args.newFee }] : [];
  });
}

export function markLogs(logs: readonly RawLog[]): MarkLog[] {
  return logs.flatMap((log): MarkLog[] => {
    const ev = decode<{ eventName: string; args: Record<string, unknown> }>(guardEvents, log);
    if (ev?.eventName === "Marked") {
      const a = ev.args as { poolId: Hex; oldStatus: number; newStatus: number; originTx: Hex };
      return [{ ...whereOf(log), poolId: a.poolId, originTx: a.originTx, kind: "marked", oldStatus: a.oldStatus, newStatus: a.newStatus }];
    }
    if (ev?.eventName === "MarkKept") {
      const a = ev.args as { poolId: Hex; status: number; originTx: Hex };
      return [{ ...whereOf(log), poolId: a.poolId, originTx: a.originTx, kind: "kept", oldStatus: a.status, newStatus: a.status }];
    }
    return [];
  });
}

export function reopenLogs(guardLogs: readonly RawLog[], testerLogs: readonly RawLog[]): Reopen[] {
  const tests = testerLogs.flatMap((log) => {
    const ev = decode<{ eventName: string; args: { poolId: Hex; caller: Address; lossBps: bigint } }>(testerAbi, log);
    return ev?.eventName === "PoolTested" ? [{ tx: log.transactionHash, poolId: ev.args.poolId, caller: ev.args.caller, lossBps: Number(ev.args.lossBps) }] : [];
  });
  return guardLogs
    .flatMap((log): Reopen[] => {
      const ev = decode<{ eventName: string; args: { poolId: Hex; oldStatus: number } }>(guardEvents, log);
      if (ev?.eventName !== "Reopened") return [];
      const test = tests.find((t) => t.tx.toLowerCase() === log.transactionHash.toLowerCase() && t.poolId.toLowerCase() === ev.args.poolId.toLowerCase());
      return [{ ...whereOf(log), poolId: ev.args.poolId, oldStatus: ev.args.oldStatus, tested: test ? { lossBps: test.lossBps, caller: test.caller } : null }];
    })
    .sort((a, b) => (a.block === b.block ? b.logIndex - a.logIndex : a.block > b.block ? -1 : 1));
}

export function reflexLogs(logs: readonly RawLog[]): ReflexLog[] {
  return logs.flatMap((log) => {
    // poolId and originTx are the first two indexed fields; the rest of the event is not needed to pair it.
    if (log.topics.length < 3) return [];
    const ev = decode<{ eventName: string }>(reflexEvents, log);
    return ev ? [{ ...whereOf(log), poolId: log.topics[1], originTx: log.topics[2] }] : [];
  });
}

export const TOPICS = {
  feeUpdated: () => topic(hookAbi, "FeeUpdated"),
};

export type HistorySource = {
  base: { getLogs: GetLogs; head: () => Promise<bigint>; window: bigint };
  lasna: { getLogs: GetLogs; head: () => Promise<bigint>; window: bigint } | null;
};

export type HistoryPlaces = { hook: Address; guard: Address; tester: Address; reflex: Address; fromBlock: bigint; lasnaFromBlock: bigint };

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 120);

export async function readHistory(src: HistorySource, at: HistoryPlaces): Promise<History> {
  const gaps: string[] = [];
  const head = await src.base.head();
  const base = (address: Address, what: string) =>
    readLogs(src.base.getLogs, { address, topics: [] }, at.fromBlock, head, src.base.window).catch((e: unknown) => {
      gaps.push(`${what} on Base Sepolia (${why(e)})`);
      return null;
    });
  const [hookL, guardL, testerL] = await Promise.all([base(at.hook, "fee changes"), base(at.guard, "marks"), base(at.tester, "tests")]);
  let lasnaHead: bigint | null = null;
  let reflexL: RawLog[] | null = null;
  if (src.lasna) {
    try {
      lasnaHead = await src.lasna.head();
      reflexL = await readLogs(src.lasna.getLogs, { address: at.reflex, topics: [] }, at.lasnaFromBlock, lasnaHead, src.lasna.window);
    } catch (e) {
      gaps.push(`reactions on Reactive Lasna (${why(e)})`);
    }
  } else gaps.push("reactions on Reactive Lasna (not read)");
  const changes = hookL ? pairChanges(feeLogs(hookL), reflexL ? reflexLogs(reflexL) : [], guardL ? markLogs(guardL) : []) : [];
  const reopens = guardL ? reopenLogs(guardL, testerL ?? []) : [];
  return { changes, reopens, head: { base: head, lasna: lasnaHead }, gaps };
}

/** "fee_changed" from a bytes32 reason. */
export function reasonText(reason: Hex): string {
  try {
    return hexToString(reason, { size: 32 });
  } catch {
    return "";
  }
}
