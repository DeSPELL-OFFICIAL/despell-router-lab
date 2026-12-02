import { decodeEventLog, type Abi, type Address, type Hex } from "viem";
import { guardAbi, hookAbi, reflexAbi, testerAbi } from "./abi";
import { pairChanges, reasonText, UNREPORTED, type Change, type FeeLog, type MarkLog, type ReflexLog, type ReopenLog, type Where } from "./trace";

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

export type History = {
  /** Newest first. */
  changes: Change[];
  reopens: ReopenLog[];
  /** Marks nobody's callback wrote: someone flagged a change Reactive had not reported. */
  flags: MarkLog[];
  /** Highest block read on each chain. */
  head: { base: bigint; lasna: bigint | null };
  /** What could not be read; empty when everything was. */
  gaps: string[];
  /** Which logs were read in full. A list whose logs were not read is "not read", never empty. */
  read: { fees: boolean; marks: boolean; tests: boolean; reactions: boolean };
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

function decode<T>(abi: Abi, log: RawLog): T | null {
  try {
    return decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] }) as T;
  } catch {
    return null;
  }
}

export function feeLogs(logs: readonly RawLog[]): FeeLog[] {
  return logs.flatMap((log) => {
    const ev = decode<{ eventName: string; args: { poolId: Hex; change: bigint; oldFee: number; newFee: number } }>(hookAbi, log);
    return ev?.eventName === "FeeUpdated" ? [{ ...whereOf(log), poolId: ev.args.poolId, change: Number(ev.args.change), oldFee: ev.args.oldFee, newFee: ev.args.newFee }] : [];
  });
}

export function markLogs(logs: readonly RawLog[]): MarkLog[] {
  return logs.flatMap((log): MarkLog[] => {
    const ev = decode<{ eventName: string; args: Record<string, unknown> }>(guardAbi, log);
    if (ev?.eventName !== "Marked" && ev?.eventName !== "MarkKept") return [];
    const a = ev.args as { poolId: Hex; oldStatus: number; newStatus: number; status: number; change: bigint; reason: Hex; originTx: Hex };
    const kind = ev.eventName === "Marked" ? "marked" : "kept";
    const base = { ...whereOf(log), poolId: a.poolId, change: Number(a.change), originTx: a.originTx, reason: reasonText(a.reason) };
    return [kind === "marked" ? { ...base, kind, oldStatus: a.oldStatus, newStatus: a.newStatus } : { ...base, kind, oldStatus: a.status, newStatus: a.status }];
  });
}

export function reopenLogs(guardLogs: readonly RawLog[], testerLogs: readonly RawLog[]): ReopenLog[] {
  const tests = testerLogs.flatMap((log) => {
    const ev = decode<{ eventName: string; args: { poolId: Hex; caller: Address; lossBps: bigint } }>(testerAbi, log);
    return ev?.eventName === "PoolTested" ? [{ tx: log.transactionHash, poolId: ev.args.poolId, caller: ev.args.caller, lossBps: Number(ev.args.lossBps) }] : [];
  });
  return newestFirst(
    guardLogs.flatMap((log): ReopenLog[] => {
      const ev = decode<{ eventName: string; args: { poolId: Hex; oldStatus: number; change: bigint; tested: boolean; by: Address } }>(guardAbi, log);
      if (ev?.eventName !== "Reopened") return [];
      const { poolId, oldStatus, change, tested, by } = ev.args;
      const test = tests.find((t) => t.tx.toLowerCase() === log.transactionHash.toLowerCase() && t.poolId.toLowerCase() === poolId.toLowerCase());
      return [{ ...whereOf(log), poolId, oldStatus, change: Number(change), tested, by: test?.caller ?? by, lossBps: test?.lossBps ?? null }];
    }),
  );
}

export function reflexLogs(logs: readonly RawLog[]): ReflexLog[] {
  return logs.flatMap((log) => {
    const ev = decode<{ eventName: string; args: { poolId: Hex; change: bigint; originTx: Hex } }>(reflexAbi, log);
    return ev?.eventName === "Reflex" ? [{ ...whereOf(log), poolId: ev.args.poolId, change: Number(ev.args.change), originTx: ev.args.originTx }] : [];
  });
}

const newestFirst = <T extends Where>(logs: T[]): T[] => logs.sort((a, b) => (a.block === b.block ? b.logIndex - a.logIndex : a.block > b.block ? -1 : 1));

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
  // Lasna is read alongside Base Sepolia's lists, so a slow Lasna answer and its second try fit in the read's time.
  const lasna = src.lasna;
  const lasnaRead = lasna
    ? (async () => {
        const h = await lasna.head();
        return { h, logs: await readLogs(lasna.getLogs, { address: at.reflex, topics: [] }, at.lasnaFromBlock, h, lasna.window) };
      })().then(
        (got) => ({ ok: true as const, ...got }),
        (e: unknown) => ({ ok: false as const, e }),
      )
    : null;
  const [hookL, guardL, testerL] = await Promise.all([base(at.hook, "fee changes"), base(at.guard, "marks"), base(at.tester, "tests")]);
  let lasnaHead: bigint | null = null;
  let reflexL: RawLog[] | null = null;
  if (lasnaRead) {
    const got = await lasnaRead;
    if (got.ok) {
      lasnaHead = got.h;
      reflexL = got.logs;
    } else gaps.push(`reactions on Reactive Lasna (${why(got.e)})`);
  } else gaps.push("reactions on Reactive Lasna (not read)");
  const marks = guardL ? markLogs(guardL) : [];
  const changes = hookL ? pairChanges(feeLogs(hookL), reflexL ? reflexLogs(reflexL) : [], marks) : [];
  const reopens = guardL ? reopenLogs(guardL, testerL ?? []) : [];
  const flags = newestFirst(marks.filter((m) => m.reason === UNREPORTED));
  return { changes, reopens, flags, head: { base: head, lasna: lasnaHead }, gaps, read: { fees: hookL !== null, marks: guardL !== null, tests: testerL !== null, reactions: reflexL !== null } };
}
