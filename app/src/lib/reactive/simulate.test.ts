import { encodeAbiParameters, encodeErrorResult, encodeEventTopics, numberToHex, pad, parseAbiParameters, type Hex, type Log } from "viem";
import { describe, expect, it } from "vitest";
import { guardAbi, guardedSwapAbi, hookAbi } from "./abi";
import { bestQuote } from "./board";
import { board, OWNER, PLATFORM, pool, START_PRICE, T } from "./fixture";
import { buildFeePlan, buildLiquidityPlan, buildOpenPlan, buildTestPlan, buildWithdrawPlan } from "./owner-plan";
import { refusedByGuard, simulatePlan, wrongMoves, type SimulateClient } from "./simulate";
import { buildSwapPlan } from "./swap-plan";

const AMOUNT = 10_000_000n;
const p = pool(0);
const swap = buildSwapPlan(PLATFORM, bestQuote(board([p]))!, { account: OWNER, usdc: AMOUNT, eth: 10n ** 16n, allowance: 0n }, T);
const WATCH = 200_000_000_000_000n;
const log = (address: Hex, topics: unknown, data: Hex) => ({ address, topics, data }) as unknown as Log;
const opened = log(PLATFORM.hook, encodeEventTopics({ abi: hookAbi, eventName: "PoolOpened", args: { poolId: p.id, owner: OWNER } }), encodeAbiParameters(parseAbiParameters("int24, uint160, uint24"), [60, 1n, 500]));
const feeSet = (fee: number) => log(PLATFORM.hook, encodeEventTopics({ abi: hookAbi, eventName: "FeeUpdated", args: { poolId: p.id, change: 2n } }), encodeAbiParameters(parseAbiParameters("uint24, uint24"), [500, fee]));
const reopened = (address: Hex = PLATFORM.guard) =>
  log(address, encodeEventTopics({ abi: guardAbi, eventName: "Reopened", args: { poolId: p.id, by: OWNER, originTx: pad("0x1") } }), encodeAbiParameters(parseAbiParameters("uint8, uint64, bool"), [2, 1n, true]));

describe("what a simulation must show", () => {
  const moved = (eth: bigint, usdc: bigint, logs: Log[] = []) => ({ eth, usdc, logs });
  it("swap: exactly the USDC, and at least the minimum ETH", () => {
    const min = swap.facts.minOut;
    expect(wrongMoves(PLATFORM, swap, moved(min, -AMOUNT))).toBeNull();
    expect(wrongMoves(PLATFORM, swap, moved(min - 1n, -AMOUNT))).toContain("less ETH than the minimum");
    expect(wrongMoves(PLATFORM, swap, moved(min, -AMOUNT - 1n))).toContain("USDC");
    expect(wrongMoves(PLATFORM, swap, moved(min, 0n))).toContain("USDC");
  });
  it("open and fee: exactly the watch fee, and the hook's own event", () => {
    const open = buildOpenPlan(PLATFORM, OWNER, { sqrtPriceX96: START_PRICE, fee: 500, watchFee: WATCH }, T);
    expect(wrongMoves(PLATFORM, open, moved(-WATCH, 0n, [opened]))).toBeNull();
    expect(wrongMoves(PLATFORM, open, moved(-WATCH, 0n))).toContain("opens no pool");
    expect(wrongMoves(PLATFORM, open, moved(-WATCH - 1n, 0n, [opened]))).toContain("ETH");
    const fee = buildFeePlan(PLATFORM, OWNER, p, 100_000, WATCH, T);
    expect(wrongMoves(PLATFORM, fee, moved(-WATCH, 0n, [feeSet(100_000)]))).toBeNull();
    expect(wrongMoves(PLATFORM, fee, moved(-WATCH, 0n, [feeSet(1)]))).toContain("does not set this fee");
    expect(wrongMoves(PLATFORM, fee, moved(-WATCH, -1n, [feeSet(100_000)]))).toContain("USDC");
  });
  it("test: moves nothing and PoolGuard itself opens the pool", () => {
    const test = buildTestPlan(PLATFORM, OWNER, p.id, T);
    expect(wrongMoves(PLATFORM, test, moved(0n, 0n, [reopened()]))).toBeNull();
    expect(wrongMoves(PLATFORM, test, moved(0n, 0n))).toContain("does not open");
    expect(wrongMoves(PLATFORM, test, moved(0n, 0n, [reopened(PLATFORM.tester)]))).toContain("does not open");
    expect(wrongMoves(PLATFORM, test, moved(-1n, 0n, [reopened()]))).toContain("ETH");
  });
  it("liquidity: at most the amount, no USDC. withdraw: only gives", () => {
    const add = buildLiquidityPlan(OWNER, p, 10n ** 15n, T);
    expect(wrongMoves(PLATFORM, add, moved(-(10n ** 15n), 0n))).toBeNull();
    expect(wrongMoves(PLATFORM, add, moved(-(10n ** 15n) - 2n, 0n))).toContain("at most");
    expect(wrongMoves(PLATFORM, add, moved(-(10n ** 15n), -1n))).toContain("USDC");
    expect(wrongMoves(PLATFORM, add, moved(0n, 0n))).toContain("ETH");
    const out = buildWithdrawPlan(OWNER, p.id, [{ id: 7n, min: { eth: 10n, usdc: 3n } }, { id: 9n, min: { eth: 0n, usdc: 2n } }], T);
    expect(wrongMoves(PLATFORM, out, moved(10n, 5n))).toBeNull();
    expect(wrongMoves(PLATFORM, out, moved(11n, 9n))).toBeNull();
    // All of the positions' minimums together, in each coin.
    expect(wrongMoves(PLATFORM, out, moved(9n, 5n))).toContain("at least");
    expect(wrongMoves(PLATFORM, out, moved(10n, 4n))).toContain("at least");
    expect(wrongMoves(PLATFORM, out, moved(0n, 0n))).toContain("nothing");
    expect(wrongMoves(PLATFORM, out, moved(-1n, 5n))).toContain("nothing");
  });
});

describe("running it", () => {
  type Call = { status: "success" | "failure"; data: Hex; gasUsed: bigint; logs?: Log[] };
  const n = (x: bigint): Call => ({ status: "success", data: numberToHex(x, { size: 32 }), gasUsed: 1n });
  const ok: Call = { status: "success", data: "0x", gasUsed: 100n };
  function client(calls: Call[] | Error, number = 101n): { client: SimulateClient; asked: unknown[][] } {
    const asked: unknown[][] = [];
    return {
      asked,
      client: {
        simulateBlocks: async ({ blocks }: { blocks: { calls: unknown[] }[] }) => {
          asked.push(blocks[0].calls);
          if (calls instanceof Error) throw calls;
          return [{ number, calls }];
        },
        getGasPrice: async () => 7n,
      } as unknown as SimulateClient,
    };
  }
  const balances = [n(50n), n(AMOUNT)];
  const after = [n(50n + swap.facts.expectedOut), n(0n)];

  it("passes with the wallet's own movements, gas per transaction, and the block it ran on", async () => {
    const { client: c, asked } = client([...balances, ok, ok, ...after]);
    expect(await simulatePlan(c, PLATFORM, swap)).toEqual({ ok: true, planId: swap.id, block: 100n, ethDelta: swap.facts.expectedOut, usdcDelta: -AMOUNT, gas: [100n, 100n], gasPrice: 7n });
    expect(asked[0].slice(2, 4)).toEqual(swap.steps.map((s) => ({ from: OWNER, to: s.tx.to, data: s.tx.data, value: 0n })));
  });

  it("simulates only what is left, and no earlier than the last confirmation", async () => {
    const { client: c, asked } = client([...balances, ok, ...after]);
    expect(await simulatePlan(c, PLATFORM, swap, 1, 100n)).toMatchObject({ ok: true });
    expect(asked[0]).toHaveLength(5);
    expect(await simulatePlan(client([...balances, ok, ...after]).client, PLATFORM, swap, 1, 101n)).toMatchObject({ ok: false, kind: "unread" });
  });

  it("names the contract's error when it refuses", async () => {
    const refuse = (data: Hex) => simulatePlan(client([...balances, ok, { status: "failure", data, gasUsed: 1n }, ...balances]).client, PLATFORM, swap);
    const marked = await refuse(encodeErrorResult({ abi: guardedSwapAbi, errorName: "PoolNotOpen", args: [p.id, 2] }));
    expect(marked).toMatchObject({ ok: false, kind: "revert", reason: "the swap would be refused (PoolNotOpen)", error: { name: "PoolNotOpen", args: [p.id, 2] } });
    expect(refusedByGuard(marked)).toBe(true);
    const changed = await refuse(encodeErrorResult({ abi: guardedSwapAbi, errorName: "PoolChangeNotReported", args: [p.id, 2n, 1n] }));
    expect(refusedByGuard(changed)).toBe(true);
    const expired = await refuse(encodeErrorResult({ abi: guardedSwapAbi, errorName: "Expired", args: [1n] }));
    expect([expired.ok, refusedByGuard(expired)]).toEqual([false, false]);
    expect(await refuse("0x")).toMatchObject({ ok: false, kind: "revert", reason: "the swap would be refused", error: null });
  });

  it("does not pass when it moves something else, or could not run", async () => {
    expect(await simulatePlan(client([...balances, ok, ok, n(50n), n(0n)]).client, PLATFORM, swap)).toMatchObject({ ok: false, kind: "moves" });
    expect(await simulatePlan(client(new Error("HTTP 429\nmore")).client, PLATFORM, swap)).toEqual({ ok: false, planId: swap.id, block: null, kind: "unread", reason: "it could not be simulated: HTTP 429", error: null });
    expect(await simulatePlan(client([{ status: "failure", data: "0x", gasUsed: 1n }, n(0n), ok, ok, ...after]).client, PLATFORM, swap)).toMatchObject({ ok: false, kind: "unread" });
  });
});
