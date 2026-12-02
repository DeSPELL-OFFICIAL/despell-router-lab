import type { Address, Hex } from "viem";
import { readHistory, windows, type GetLogs, type History, type HistoryPlaces, type LogQuery, type RawLog } from "./history";
import { LASNA_LOG_WINDOW, LASNA_RPCS, LOG_INDEX, LOG_RPCS, LOG_WINDOW, WIDE_LOG_RPC, WIDE_LOG_WINDOW } from "./rpc";

/*
  Where the proof page's history comes from, on the server. For Base Sepolia
  the explorer's log index first (one request a contract, a few pages at
  most), then a wide-range public node. Its values are for the history only:
  no route, mark or open pool is ever judged from them.

  Every request has a time limit and the whole read has one. One read is
  shared by every visitor for HISTORY_TTL_MS. When nothing can be read the
  answer says so; it is never an empty history.

  Lasna has one public node, and it sometimes takes longer than a request's
  limit, so each of its requests is asked twice, within LASNA_MS for its whole
  part, which leaves the rest of the read its time.
*/

const REQUEST_MS = 8_000;
const WHOLE_MS = 25_000;
const LASNA_MS = 15_000;
export const HISTORY_TTL_MS = 30_000;
const FAILED_TTL_MS = 10_000;
/** Explorer pages of 1000 logs a contract. More than that and the RPC reads it instead. */
const INDEX_PAGES = 5;
/** Lasna windows at most (about 16 days). */
const LASNA_WINDOWS = 48n;
/** Base Sepolia windows asked for block milliseconds, all at once, so they fit in one request's time. */
const MS_WINDOWS = 4;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** `within` ends the request early when a larger part of the read runs out of time. */
async function json(fetcher: Fetch, url: string, body?: unknown, within?: AbortSignal): Promise<unknown> {
  const own = AbortSignal.timeout(REQUEST_MS);
  const res = await fetcher(url, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: within ? AbortSignal.any([own, within]) : own,
    // No `cache` option: an explicit no-store would render the proof page on every request instead of every 30 s.
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function rpc<T>(fetcher: Fetch, url: string, method: string, params: unknown[], within?: AbortSignal): Promise<T> {
  const answer = (await json(fetcher, url, { jsonrpc: "2.0", id: 1, method, params }, within)) as { result?: T; error?: { message?: string } };
  if (answer.error || answer.result === undefined) throw new Error(answer.error?.message ?? "no result");
  return answer.result;
}

const hex = (n: bigint) => `0x${n.toString(16)}`;

/** eth_getLogs as the node returns it, so fields some nodes add (block time in ms) are kept. */
export const rpcLogs = (fetcher: Fetch, url: string, within?: AbortSignal): GetLogs => (q) =>
  rpc<RawLog[]>(fetcher, url, "eth_getLogs", [{ address: q.address, topics: q.topics, fromBlock: hex(q.fromBlock), toBlock: hex(q.toBlock) }], within);

/** The first of `urls` that answers. */
const firstOf = <A extends unknown[], R>(fns: ((...a: A) => Promise<R>)[]) => async (...a: A): Promise<R> => {
  let last: unknown = new Error("no node");
  for (const fn of fns) {
    try {
      return await fn(...a);
    } catch (e) {
      last = e;
    }
  }
  throw last;
};

type IndexLog = { address: Address; topics: (Hex | null)[]; data: Hex; blockNumber: Hex; timeStamp: Hex; logIndex: Hex; transactionHash: Hex; transactionIndex: Hex };

/** The explorer's logs of one contract from `fromBlock`, oldest first, as RawLog. Throws when it cannot give them all. */
export async function indexLogs(fetcher: Fetch, base: string, q: LogQuery): Promise<RawLog[]> {
  const seen = new Map<string, RawLog>();
  let from = q.fromBlock;
  for (let page = 0; page < INDEX_PAGES; page++) {
    const url = `${base}?module=logs&action=getLogs&address=${q.address}&fromBlock=${from}&toBlock=${q.toBlock}`;
    const answer = (await json(fetcher, url)) as { status?: string; message?: string; result?: IndexLog[] | string };
    if (!Array.isArray(answer.result)) {
      if (answer.status === "0" && /no (records|logs) found/iu.test(answer.message ?? "")) return [...seen.values()];
      throw new Error(`log index: ${answer.message ?? "no answer"}`);
    }
    for (const l of answer.result) {
      const raw: RawLog = {
        address: l.address,
        topics: l.topics.filter((t): t is Hex => t !== null),
        data: l.data,
        blockNumber: l.blockNumber,
        transactionHash: l.transactionHash,
        transactionIndex: l.transactionIndex,
        logIndex: l.logIndex,
        blockTimestamp: l.timeStamp,
      };
      seen.set(`${l.transactionHash}:${BigInt(l.logIndex)}`, raw);
    }
    if (answer.result.length < 1000) return [...seen.values()];
    // A full page: ask again from its last block (logs of that block may repeat; they are kept once).
    from = BigInt(answer.result[answer.result.length - 1].blockNumber);
  }
  throw new Error("log index: too many logs to page through");
}

/**
  Windows the node accepts that hold these blocks, newest first, MS_WINDOWS at
  most. Base Sepolia makes a block every 0.2 s, so one window is under three
  hours: the newest window alone loses a change a few hours old.
*/
export function msWindows(blocks: readonly bigint[]): [bigint, bigint][] {
  const span = LOG_WINDOW - 1n;
  const out: [bigint, bigint][] = [];
  for (const b of [...new Set(blocks)].sort((x, y) => (x > y ? -1 : x < y ? 1 : 0))) {
    if (out.length > 0 && b >= out[out.length - 1][0]) continue;
    if (out.length === MS_WINDOWS) break;
    out.push([b > span ? b - span : 0n, b]);
  }
  return out;
}

/** Block times in milliseconds of the logs in the blocks given, from a node that reports them. A window that fails leaves its logs in whole seconds. */
export async function msOf(fetcher: Fetch, addresses: Address[], blocks: readonly bigint[]): Promise<Map<string, Hex>> {
  const got = await Promise.allSettled(
    msWindows(blocks).map(([fromBlock, toBlock]) => rpcLogs(fetcher, LOG_RPCS[0])({ address: addresses as unknown as Address, topics: [], fromBlock, toBlock })),
  );
  const out = new Map<string, Hex>();
  for (const g of got) {
    if (g.status !== "fulfilled") continue;
    for (const l of g.value) if (l.blockTimestampMs) out.set(`${l.transactionHash.toLowerCase()}:${BigInt(l.logIndex)}`, l.blockTimestampMs);
  }
  return out;
}

export type HistoryAnswer = { ok: true; history: History; readAt: number; source: string } | { ok: false; why: string; readAt: number };

export async function loadHistory(places: HistoryPlaces, fetcher: Fetch = fetch, nowMs: () => number = Date.now): Promise<HistoryAnswer> {
  const baseHead = firstOf(LOG_RPCS.map((url) => () => rpc<Hex>(fetcher, url, "eth_blockNumber", []).then(BigInt)));
  // Every Lasna node twice, all within LASNA_MS.
  const lasnaTries = [...LASNA_RPCS, ...LASNA_RPCS];
  const lasnaTime = AbortSignal.timeout(LASNA_MS);
  const lasnaHead = firstOf(lasnaTries.map((url) => () => rpc<Hex>(fetcher, url, "eth_blockNumber", [], lasnaTime).then(BigInt)));
  const wide = rpcLogs(fetcher, WIDE_LOG_RPC);
  let used = LOG_INDEX ? "log index" : "RPC";
  // One request for a contract's whole range: the explorer's index, else the wide node window by window.
  const baseLogs: GetLogs = async (q) => {
    if (LOG_INDEX) {
      try {
        return await indexLogs(fetcher, LOG_INDEX, q);
      } catch {
        used = "RPC";
      }
    }
    const out: RawLog[] = [];
    for (const [fromBlock, toBlock] of windows(q.fromBlock, q.toBlock, WIDE_LOG_WINDOW)) out.push(...(await wide({ ...q, fromBlock, toBlock })));
    return out;
  };
  const lasnaLogs = firstOf(lasnaTries.map((url) => rpcLogs(fetcher, url, lasnaTime)));
  const run = async (): Promise<HistoryAnswer> => {
    const head = await baseHead();
    let lasnaStart = places.lasnaFromBlock;
    const lasna = {
      getLogs: lasnaLogs,
      window: LASNA_LOG_WINDOW,
      head: async () => {
        const h = await lasnaHead();
        const earliest = h > LASNA_WINDOWS * LASNA_LOG_WINDOW ? h - LASNA_WINDOWS * LASNA_LOG_WINDOW : 0n;
        if (earliest > lasnaStart) lasnaStart = earliest;
        return h;
      },
    };
    // Windows are cut from the watch's first block; only the last LASNA_WINDOWS are asked, and none backwards.
    const lasnaFrom: GetLogs = async (q) => (q.toBlock < lasnaStart ? [] : lasnaLogs({ ...q, fromBlock: q.fromBlock < lasnaStart ? lasnaStart : q.fromBlock }));
    const history = await readHistory(
      { base: { getLogs: baseLogs, head: async () => head, window: head - places.fromBlock + 1n }, lasna: { ...lasna, getLogs: lasnaFrom } },
      places,
    );
    if (lasnaStart > places.lasnaFromBlock) history.gaps.push(`reactions on Reactive Lasna before block ${lasnaStart} (not read)`);
    try {
      const blocks = history.changes.flatMap((c) => (c.mark ? [c.change.block, c.mark.block] : [c.change.block]));
      const ms = await msOf(fetcher, [places.hook, places.guard], blocks);
      const fill = <T extends { tx: Hex; logIndex: number; atMs: number | null }>(w: T | null) => {
        const v = w && ms.get(`${w.tx.toLowerCase()}:${w.logIndex}`);
        if (w && v) w.atMs = Number(BigInt(v));
      };
      for (const c of history.changes) {
        fill(c.change);
        fill(c.mark);
        if (c.mark && c.change.atMs !== null && c.mark.atMs !== null) c.took = { blocks: Number(c.mark.block - c.change.block), seconds: (c.mark.atMs - c.change.atMs) / 1000, precision: "ms" };
      }
    } catch {
      // Whole-second times stay, and say so.
    }
    return { ok: true, history, readAt: nowMs(), source: used };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([run(), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("the chains took too long to answer")), WHOLE_MS)))]);
  } catch (error) {
    return { ok: false, why: (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 160), readAt: nowMs() };
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a read has every list it asks for: Lasna's reactions as well as Base Sepolia's logs. */
export const readAll = (a: HistoryAnswer): boolean => a.ok && Object.values(a.history.read).every(Boolean);

let cached: { key: string; until: number; answer: Promise<HistoryAnswer> } | null = null;

/** One read shared by every request for a while; a read that failed or lacks a list is retried sooner. */
export function sharedHistory(places: HistoryPlaces, nowMs: () => number = Date.now): Promise<HistoryAnswer> {
  const key = JSON.stringify(places, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  const now = nowMs();
  if (cached && cached.key === key && cached.until > now) return cached.answer;
  const answer = loadHistory(places, fetch, nowMs);
  const entry = { key, until: now + HISTORY_TTL_MS, answer };
  cached = entry;
  void answer.then((a) => {
    if (!readAll(a) && cached === entry) entry.until = nowMs() + FAILED_TTL_MS;
  });
  return answer;
}

let drewAll = false;

/**
  The history a render of the proof page draws. When a render throws, Next
  keeps serving the page it last generated ("the last successfully generated
  data will continue to be served", Incremental Static Regeneration). So once
  this server has drawn a history with every list, a read that lacks one
  throws, and that page stays, with the time it was read on it. A first
  render, the build's included, draws what it read, gaps and all.
*/
export async function historyToDraw(places: HistoryPlaces, nowMs: () => number = Date.now): Promise<HistoryAnswer> {
  const answer = await sharedHistory(places, nowMs);
  if (readAll(answer)) drewAll = true;
  else if (drewAll) throw new Error(`proof history kept as last drawn; this read lacks ${answer.ok ? answer.history.gaps.join("; ") : answer.why}`);
  return answer;
}
