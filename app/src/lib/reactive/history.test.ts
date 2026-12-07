import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbiParameters, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { guardAbi, hookAbi, reflexAbi, testerAbi } from "./abi";
import { readHistory, readLogs, windows, type GetLogs, type RawLog } from "./history";

const POOL = `0x${"aa".repeat(32)}` as Hex;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const HOOK = getAddress("0x1000000000000000000000000000000000000001");
const GUARD = getAddress("0x1000000000000000000000000000000000000002");
const TESTER = getAddress("0x1000000000000000000000000000000000000003");
const REFLEX = getAddress("0x1000000000000000000000000000000000000004");
const hex = (n: number | bigint) => `0x${n.toString(16)}` as Hex;

function log(address: Hex, topics: Hex[], data: Hex, block: number, tx: number, extra: Partial<RawLog> = {}): RawLog {
  return { address: address as never, topics, data, blockNumber: hex(block), transactionHash: H(tx), transactionIndex: "0x0", logIndex: "0x1", blockTimestamp: hex(1_000 + block), ...extra };
}
const fee = (block: number, tx: number, change: bigint, oldFee: number, newFee: number) =>
  log(HOOK, encodeEventTopics({ abi: hookAbi, eventName: "FeeUpdated", args: { poolId: POOL, change } }) as Hex[], encodeAbiParameters(parseAbiParameters("uint24, uint24"), [oldFee, newFee]), block, tx, { blockTimestampMs: hex((1_000 + block) * 1000 + 200) });
const ZERO32 = `0x${"00".repeat(32)}` as Hex;
const FEE_CHANGED = `0x${Buffer.from("fee_changed").toString("hex").padEnd(64, "0")}` as Hex;
const FLAGGED = `0x${Buffer.from("unreported_change").toString("hex").padEnd(64, "0")}` as Hex;
const marked = (block: number, tx: number, change: bigint, originTx: Hex, reason = FEE_CHANGED) =>
  log(GUARD, encodeEventTopics({ abi: guardAbi, eventName: "Marked", args: { poolId: POOL, originTx } }) as Hex[], encodeAbiParameters(parseAbiParameters("uint8, uint8, bytes32, uint64, uint256"), [0, 2, reason, change, 5n]), block, tx, { blockTimestampMs: hex((1_000 + block) * 1000 + 600) });
const reopened = (block: number, tx: number) =>
  log(GUARD, encodeEventTopics({ abi: guardAbi, eventName: "Reopened", args: { poolId: POOL, by: TESTER, originTx: H(1) } }) as Hex[], encodeAbiParameters(parseAbiParameters("uint8, uint64, bool"), [2, 1n, true]), block, tx);
const tested = (block: number, tx: number) =>
  log(TESTER, encodeEventTopics({ abi: testerAbi, eventName: "PoolTested", args: { poolId: POOL, caller: HOOK } }) as Hex[], encodeAbiParameters(parseAbiParameters("uint64, uint24, uint256, uint256, uint256"), [1n, 500, 1n, 2n, 12n]), block, tx);
const reflex = (block: number, tx: number, change: bigint, origin: number) =>
  log(REFLEX, encodeEventTopics({ abi: reflexAbi, eventName: "Reflex", args: { poolId: POOL, originTx: H(origin) } }) as Hex[], encodeAbiParameters(parseAbiParameters("bytes32, uint8, uint64, uint24, uint24, uint256"), [FEE_CHANGED, 2, change, 500, 100_000, 5n]), block, tx, { blockTimestamp: undefined });

describe("reading logs in windows", () => {
  it("covers the range exactly", () => {
    expect(windows(10n, 25n, 10n)).toEqual([
      [10n, 19n],
      [20n, 25n],
    ]);
    expect(windows(10n, 10n, 10n)).toEqual([[10n, 10n]]);
    expect(windows(11n, 10n, 10n)).toEqual([]);
  });
  it("asks every window and keeps their order", async () => {
    const asked: [bigint, bigint][] = [];
    const getLogs: GetLogs = async (q) => {
      asked.push([q.fromBlock, q.toBlock]);
      return [log(HOOK, [], "0x", Number(q.fromBlock), 1)];
    };
    const out = await readLogs(getLogs, { address: HOOK, topics: [] }, 0n, 99n, 10n, 3);
    expect(asked).toHaveLength(10);
    expect(out.map((l) => Number(BigInt(l.blockNumber)))).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });
});

describe("the history", () => {
  const logs: Record<string, RawLog[]> = {
    [HOOK]: [fee(100, 1, 1n, 0, 500), fee(200, 2, 2n, 500, 100_000)],
    [GUARD]: [marked(206, 12, 2n, H(2)), reopened(150, 13), marked(280, 14, 1n, ZERO32, FLAGGED)],
    [TESTER]: [tested(150, 13)],
    [REFLEX]: [reflex(9_000, 22, 2n, 2)],
  };
  const getLogs: GetLogs = async (q) => logs[q.address].filter((l) => BigInt(l.blockNumber) >= q.fromBlock && BigInt(l.blockNumber) <= q.toBlock);
  const places = { hook: HOOK, guard: GUARD, tester: TESTER, reflex: REFLEX, fromBlock: 1n, lasnaFromBlock: 1n };

  it("pairs each change with its reaction and mark, and times it on Base Sepolia's clock", async () => {
    const h = await readHistory({ base: { getLogs, head: async () => 300n, window: 50n }, lasna: { getLogs, head: async () => 9_100n, window: 1_000n } }, places);
    expect(h.gaps).toEqual([]);
    expect(h.read).toEqual({ fees: true, marks: true, tests: true, reactions: true });
    expect(h.changes).toHaveLength(2);
    const [raise, open] = h.changes;
    expect([raise.change.oldFee, raise.change.newFee]).toEqual([500, 100_000]);
    expect(raise.detect?.tx).toBe(H(22));
    expect(raise.mark?.tx).toBe(H(12));
    expect(raise.took).toEqual({ blocks: 6, seconds: 6.4, precision: "ms" });
    expect(open.mark).toBeNull();
    expect(h.reopens).toEqual([expect.objectContaining({ tx: H(13), oldStatus: 2, change: 1, tested: true, lossBps: 12, by: HOOK })]);
    expect(h.flags.map((f) => [f.tx, f.reason])).toEqual([[H(14), "unreported_change"]]);
  });

  it("says what it could not read, and never fills it in", async () => {
    const failing: GetLogs = async (q) => {
      if (q.address === GUARD) throw new Error("HTTP 429");
      return getLogs(q);
    };
    const h = await readHistory({ base: { getLogs: failing, head: async () => 300n, window: 50n }, lasna: null }, places);
    expect(h.gaps).toEqual(["marks on Base Sepolia (HTTP 429)", "reactions on Reactive Lasna (not read)"]);
    expect(h.read).toEqual({ fees: true, marks: false, tests: true, reactions: false });
    expect(h.changes.every((c) => c.mark === null && c.detect === null && c.took === null)).toBe(true);
    expect([h.reopens, h.flags]).toEqual([[], []]);
  });
});

describe("a pool marked because its change went unreported, then reported late", () => {
  // The guard keeps the pool narrowed and, from contracts 0b46765 on, stores the late report's reason and origin
  // in place of the flag's. The history is read from the logs, which never change: the flag stays listed, and the
  // late report pairs with the change it answers as a kept mark.
  const kept = (block: number, tx: number, change: bigint, originTx: Hex) =>
    log(GUARD, encodeEventTopics({ abi: guardAbi, eventName: "MarkKept", args: { poolId: POOL, originTx } }) as Hex[], encodeAbiParameters(parseAbiParameters("uint8, uint8, bytes32, uint64, uint256"), [2, 2, FEE_CHANGED, change, 200n]), block, tx);
  const logs: Record<string, RawLog[]> = {
    [HOOK]: [fee(100, 1, 1n, 0, 500), fee(200, 2, 2n, 500, 3_000)],
    [GUARD]: [marked(104, 11, 1n, H(1)), marked(330, 14, 1n, ZERO32, FLAGGED), kept(340, 15, 2n, H(2))],
    [TESTER]: [],
    [REFLEX]: [],
  };
  const getLogs: GetLogs = async (q) => logs[q.address].filter((l) => BigInt(l.blockNumber) >= q.fromBlock && BigInt(l.blockNumber) <= q.toBlock);

  it("keeps the flag, and gives the change its late report", async () => {
    const h = await readHistory({ base: { getLogs, head: async () => 400n, window: 50n }, lasna: null }, { hook: HOOK, guard: GUARD, tester: TESTER, reflex: REFLEX, fromBlock: 1n, lasnaFromBlock: 1n });
    const [late, open] = h.changes;
    expect(late.mark).toMatchObject({ tx: H(15), kind: "kept", newStatus: 2, reason: "fee_changed" });
    expect(late.took?.blocks).toBe(140);
    expect(open.mark?.tx).toBe(H(11));
    expect(h.flags.map((f) => [f.tx, f.change, f.reason])).toEqual([[H(14), 1, "unreported_change"]]);
  });
});
