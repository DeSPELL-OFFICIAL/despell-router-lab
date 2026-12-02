import { encodeAbiParameters, encodeEventTopics, pad, parseAbiParameters, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hookAbi } from "./abi";
import { indexLogs, loadHistory, msOf, msWindows, readAll, sharedHistory, type Fetch } from "./history-source";
import { HOOK, PLATFORM } from "./fixture";
import { LASNA_LOG_WINDOW, LASNA_RPCS, LOG_WINDOW } from "./rpc";

const POOL = pad("0x01");
const feeTopics = (change: bigint) => encodeEventTopics({ abi: hookAbi, eventName: "FeeUpdated", args: { poolId: POOL, change } }) as Hex[];
const feeData = encodeAbiParameters(parseAbiParameters("uint24, uint24"), [500, 100_000]);
const H = (n: number) => pad(`0x${n.toString(16)}`) as Hex;
const indexLog = (block: number, i: number) => ({ address: HOOK, topics: [...feeTopics(BigInt(i + 1)), null, null], data: feeData, blockNumber: `0x${block.toString(16)}`, timeStamp: "0x10", logIndex: "0x0", transactionHash: H(i), transactionIndex: "0x0" });

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("the explorer's log index", () => {
  it("pages through full pages from the last block and keeps each log once", async () => {
    const asked: string[] = [];
    const first = Array.from({ length: 1000 }, (_, i) => indexLog(100 + Math.floor(i / 2), i));
    const fetcher: Fetch = async (url) => {
      asked.push(url);
      return asked.length === 1 ? reply({ status: "1", result: first }) : reply({ status: "1", result: [first[999], indexLog(700, 1000)] });
    };
    const logs = await indexLogs(fetcher, "https://index", { address: HOOK, topics: [], fromBlock: 1n, toBlock: 900n });
    expect(logs).toHaveLength(1001);
    expect(asked[1]).toContain(`fromBlock=${100 + 499}`);
    expect(logs[0].topics).toHaveLength(3);
    expect(logs[0].blockTimestamp).toBe("0x10");
  });
  it("reads none as none, and an error as an error", async () => {
    expect(await indexLogs(async () => reply({ status: "0", message: "No logs found", result: [] }), "u", { address: HOOK, topics: [], fromBlock: 1n, toBlock: 2n })).toEqual([]);
    await expect(indexLogs(async () => reply({ status: "0", message: "Max rate limit reached", result: "Max rate limit reached" }), "u", { address: HOOK, topics: [], fromBlock: 1n, toBlock: 2n })).rejects.toThrow(/rate limit/u);
  });
});

describe("the history read", () => {
  it("is not an empty history when nothing answers", async () => {
    const answer = await loadHistory(PLATFORM, async () => reply({}, 503), () => 7);
    expect(answer).toEqual({ ok: false, why: "HTTP 503", readAt: 7 });
  });
  it("falls back to the RPC when the index fails, and says which lists it could not read", async () => {
    const fetcher: Fetch = async (url, init) => {
      if (!init?.body) return reply({}, 429);
      const { method, params } = JSON.parse(String(init.body)) as { method: string; params: [{ address: string | string[] }] };
      if (method === "eth_blockNumber") return reply({ jsonrpc: "2.0", id: 1, result: "0x64" });
      const address = params[0].address;
      if (Array.isArray(address)) return reply({ jsonrpc: "2.0", id: 1, result: [] });
      if (address === PLATFORM.guard) return reply({ jsonrpc: "2.0", id: 1, error: { message: "boom" } });
      return reply({ jsonrpc: "2.0", id: 1, result: [] });
    };
    const answer = await loadHistory(PLATFORM, fetcher, () => 7);
    if (!answer.ok) throw new Error(answer.why);
    expect(answer.source).toBe("RPC");
    expect(answer.history.read).toEqual({ fees: true, marks: false, tests: true, reactions: true });
    expect(answer.history.gaps).toEqual(["marks on Base Sepolia (boom)"]);
  });
  it("reads only Lasna's last windows when the watch is old, and never asks a range backwards", async () => {
    const lasnaHead = PLATFORM.lasnaFromBlock + 60n * LASNA_LOG_WINDOW;
    const asked: [bigint, bigint][] = [];
    const fetcher: Fetch = async (url, init) => {
      if (!init?.body) return reply({}, 429);
      const { method, params } = JSON.parse(String(init.body)) as { method: string; params: [{ fromBlock: Hex; toBlock: Hex }] };
      const lasna = LASNA_RPCS.includes(url);
      if (method === "eth_blockNumber") return reply({ jsonrpc: "2.0", id: 1, result: lasna ? `0x${lasnaHead.toString(16)}` : "0x64" });
      if (lasna && method === "eth_getLogs") asked.push([BigInt(params[0].fromBlock), BigInt(params[0].toBlock)]);
      return reply({ jsonrpc: "2.0", id: 1, result: [] });
    };
    const answer = await loadHistory(PLATFORM, fetcher, () => 7);
    if (!answer.ok) throw new Error(answer.why);
    const start = lasnaHead - 48n * LASNA_LOG_WINDOW;
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(([from, to]) => from <= to && from >= start)).toBe(true);
    expect(asked.length).toBeLessThanOrEqual(49);
    expect(answer.history.read.reactions).toBe(true);
    expect(answer.history.gaps).toEqual([`reactions on Reactive Lasna before block ${start} (not read)`]);
  });
});

/** A Base Sepolia that answers with no logs, and a Lasna whose node answers as `lasna` says, call by call. */
function chain(lasna: (call: number) => "answers" | "times out") {
  const asked = { lasna: 0 };
  const lasnaHead = PLATFORM.lasnaFromBlock + 10n;
  const fetcher: Fetch = async (url, init) => {
    if (!init?.body) return reply({}, 429);
    const { method } = JSON.parse(String(init.body)) as { method: string };
    if (LASNA_RPCS.includes(url)) {
      if (lasna(asked.lasna++) === "times out") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return reply({ jsonrpc: "2.0", id: 1, result: method === "eth_blockNumber" ? `0x${lasnaHead.toString(16)}` : [] });
    }
    return reply({ jsonrpc: "2.0", id: 1, result: method === "eth_blockNumber" ? "0x64" : [] });
  };
  return { fetcher, asked };
}

describe("Lasna's one node", () => {
  it("is asked a second time when its first answer does not come", async () => {
    const { fetcher, asked } = chain((call) => (call % 2 === 0 ? "times out" : "answers"));
    const answer = await loadHistory(PLATFORM, fetcher, () => 7);
    if (!answer.ok) throw new Error(answer.why);
    expect(asked.lasna).toBe(4);
    expect(answer.history.read.reactions).toBe(true);
    expect(answer.history.gaps).toEqual([]);
    expect(readAll(answer)).toBe(true);
  });
  it("is not read after two tries, and the rest of the history still is", async () => {
    const { fetcher, asked } = chain(() => "times out");
    const answer = await loadHistory(PLATFORM, fetcher, () => 7);
    if (!answer.ok) throw new Error(answer.why);
    expect(asked.lasna).toBe(2);
    expect(answer.history.read).toEqual({ fees: true, marks: true, tests: true, reactions: false });
    expect(answer.history.gaps).toEqual(["reactions on Reactive Lasna (The operation was aborted due to timeout)"]);
    expect(readAll(answer)).toBe(false);
  });
});

describe("the shared read", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("keeps a read without Lasna for 10 s and a whole read for 30 s", async () => {
    let lasna: "answers" | "times out" = "times out";
    const { fetcher } = chain(() => lasna);
    vi.stubGlobal("fetch", fetcher);
    let now = 1_000_000;
    const at = { ...PLATFORM, fromBlock: 2n };
    const first = await sharedHistory(at, () => now);
    expect(readAll(first)).toBe(false);
    lasna = "answers";
    now += 9_000;
    expect(await sharedHistory(at, () => now)).toBe(first);
    now += 2_000;
    const second = await sharedHistory(at, () => now);
    expect(readAll(second)).toBe(true);
    lasna = "times out";
    now += 29_000;
    expect(await sharedHistory(at, () => now)).toBe(second);
  });
});

describe("the history a render draws", () => {
  afterEach(() => vi.unstubAllGlobals());
  const fresh = async () => {
    vi.resetModules();
    return (await import("./history-source")).historyToDraw;
  };

  it("on a first render, draws a read without Lasna with its gap and read time", async () => {
    const historyToDraw = await fresh();
    vi.stubGlobal("fetch", chain(() => "times out").fetcher);
    const answer = await historyToDraw({ ...PLATFORM, fromBlock: 3n }, () => 2_000_000);
    if (!answer.ok) throw new Error(answer.why);
    expect(answer.readAt).toBe(2_000_000);
    expect(answer.history.read.reactions).toBe(false);
    expect(answer.history.gaps).toEqual(["reactions on Reactive Lasna (The operation was aborted due to timeout)"]);
  });

  it("after a whole history, throws on a read that lacks part of it, so the page drawn stays", async () => {
    const historyToDraw = await fresh();
    let lasna: "answers" | "times out" = "answers";
    let base = true;
    const { fetcher } = chain(() => lasna);
    vi.stubGlobal("fetch", (async (url, init) => (base || LASNA_RPCS.includes(url) ? fetcher(url, init) : reply({}, 503))) as Fetch);
    let now = 3_000_000;
    const at = { ...PLATFORM, fromBlock: 4n };
    expect(readAll(await historyToDraw(at, () => now))).toBe(true);
    lasna = "times out";
    now += 31_000;
    await expect(historyToDraw(at, () => now)).rejects.toThrow("proof history kept as last drawn; this read lacks reactions on Reactive Lasna (The operation was aborted due to timeout)");
    lasna = "answers";
    base = false;
    now += 11_000;
    await expect(historyToDraw(at, () => now)).rejects.toThrow("proof history kept as last drawn; this read lacks HTTP 503");
    base = true;
    now += 11_000;
    expect(readAll(await historyToDraw(at, () => now))).toBe(true);
  });
});

describe("block milliseconds", () => {
  it("are asked in windows that hold the changes and marks, newest first, four at most, none wider than the node takes", () => {
    const ws = msWindows([300_000n, 299_990n, 250_000n, 249_000n, 150_000n, 100_000n, 60_000n, 10n]);
    expect(ws).toEqual([
      [300_000n - LOG_WINDOW + 1n, 300_000n],
      [250_000n - LOG_WINDOW + 1n, 250_000n],
      [150_000n - LOG_WINDOW + 1n, 150_000n],
      [100_000n - LOG_WINDOW + 1n, 100_000n],
    ]);
    expect(ws.every(([from, to]) => to - from + 1n === LOG_WINDOW)).toBe(true);
    expect(msWindows([10n])).toEqual([[0n, 10n]]);
    expect(msWindows([])).toEqual([]);
  });

  it("are kept from the windows that answered when another fails", async () => {
    const fetcher: Fetch = async (_url, init) => {
      const { params } = JSON.parse(String(init?.body)) as { params: [{ toBlock: Hex }] };
      if (BigInt(params[0].toBlock) === 100_000n) return reply({}, 429);
      return reply({ jsonrpc: "2.0", id: 1, result: [{ transactionHash: H(1), logIndex: "0x2", blockTimestampMs: "0x1f4" }, { transactionHash: H(2), logIndex: "0x0" }] });
    };
    const ms = await msOf(fetcher, [HOOK], [200_000n, 100_000n]);
    expect([...ms]).toEqual([[`${H(1)}:2`, "0x1f4"]]);
  });

  it("reach a change older than the node's last window", async () => {
    const fee = { address: HOOK, topics: feeTopics(1n), data: feeData, blockNumber: "0x64", transactionHash: H(9), transactionIndex: "0x0", logIndex: "0x0", blockTimestamp: "0x10" };
    const msAsked: [bigint, bigint][] = [];
    const fetcher: Fetch = async (url, init) => {
      if (!init?.body) return reply({}, 429);
      const { method, params } = JSON.parse(String(init.body)) as { method: string; params: [{ address: string | string[]; fromBlock: Hex; toBlock: Hex }] };
      if (method === "eth_blockNumber") return reply({ jsonrpc: "2.0", id: 1, result: LASNA_RPCS.includes(url) ? "0x1" : `0x${(200_000).toString(16)}` });
      const { address, fromBlock, toBlock } = params[0];
      if (Array.isArray(address)) {
        msAsked.push([BigInt(fromBlock), BigInt(toBlock)]);
        return reply({ jsonrpc: "2.0", id: 1, result: [{ ...fee, blockTimestampMs: "0x3e8" }] });
      }
      return reply({ jsonrpc: "2.0", id: 1, result: address === HOOK ? [fee] : [] });
    };
    const answer = await loadHistory(PLATFORM, fetcher, () => 7);
    if (!answer.ok) throw new Error(answer.why);
    expect(msAsked).toEqual([[0n, 100n]]);
    expect(answer.history.changes[0].change.atMs).toBe(1000);
  });
});
