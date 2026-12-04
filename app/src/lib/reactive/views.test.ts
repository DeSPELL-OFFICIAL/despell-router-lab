import { encodeErrorResult, type TransactionReceipt } from "viem";
import { describe, expect, it } from "vitest";
import { guardedSwapAbi, positionManagerAbi, tankAbi, testerAbi } from "./abi";
import { bestQuote } from "./board";
import { checkFor, gasLimits, simulationState, TANK_GAS_LEFT, type Shared } from "./card";
import { cancelledLine, errorText } from "./error-text";
import { board, fresh, narrowed, OWNER, PLATFORM, pool, START_PRICE, T } from "./fixture";
import { LIQUIDITY_ETH, withdrawMin } from "./owner-plan";
import { actionOfStep, buildOwnerPlan, FIRST_START, ownerCard, ownerLacks, priceSource } from "./owner-view";
import { passedOnce, traceBehind, type PoolTrace } from "./pool-trace";
import type { Params } from "./reads";
import { decodeRevert, type Simulated } from "./simulate";
import { buildSwapPlan } from "./swap-plan";
import { leftOutLines, parseUsdc, planStop, swapCard, swapLacks, type SwapState } from "./swap-view";
import { watchLine } from "./watch";

const PARAMS: Params = { watchFee: 200_000_000_000_000n, stableSeconds: 60, maxFee: 10_000, trialUsdc: 1_000_000n, maxLossBps: 250, unreportedAfter: 120 };
const A = pool(0, { sqrtPriceX96: START_PRICE });
const B = pool(1, { pays: 3_200_000_000_000_000n });
const b = board([A, B]);
const wallet = { account: OWNER, usdc: 50_000_000n, eth: 10n ** 16n, allowance: 0n };
const plan = buildSwapPlan(PLATFORM, bestQuote(b)!, wallet, T);
const passed = (p: { id: `0x${string}` }): Simulated => ({ ok: true, planId: p.id, block: 9n, ethDelta: 1n, usdcDelta: -1n, gas: [50_000n, 150_000n], gasPrice: 10n });

function swapState(over: Partial<SwapState> = {}): SwapState {
  return { platform: PLATFORM, board: b, amountIn: 10_000_000n, quote: bestQuote(b), wallet, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan, sim: passed(plan) }, prepError: null, stale: false, ...over };
}

describe("the swap card", () => {
  it("says what leaves, what arrives at least, and through which pool, from the decoded bytes", () => {
    const card = swapCard(swapState());
    expect(card.check).toMatchObject({ tone: "ok", title: "Checked" });
    expect(card.check?.items).toContain("Pool A open");
    expect(card.check?.items).toContain(`your wallet ${OWNER.slice(0, 6)}`);
    expect(card.sends).toMatchObject({ amount: "-10", token: "USDC" });
    expect(card.receives?.note).toBe(`min ${"0.0032835"}`);
    expect(card.route?.label).toBe("Pool A · Uniswap v4");
    expect(card.signLabel).toBe("Approve and swap");
    expect(card.simulation).toBe("passed");
  });
  it("shows no amount while the field holds text that is not one, unless a plan is already on screen", () => {
    expect(swapCard(swapState({ prepared: null, quote: null, typed: null })).sends).toEqual({ amount: "—", token: "USDC", note: "enter an amount" });
    expect(swapCard(swapState({ prepared: null, quote: null, typed: 5_000_000n })).sends).toMatchObject({ amount: "-10" });
    expect(swapCard(swapState({ typed: null })).sends).toMatchObject({ amount: "-10" });
  });
  it("refuses a plan whose pool is not on the list", () => {
    const card = swapCard(swapState({ board: board([B]) }));
    expect(card.check).toMatchObject({ tone: "stop", title: "These transactions do not match the card" });
  });
  it("names the guard's refusal in simulation", () => {
    const error = decodeRevert(encodeErrorResult({ abi: guardedSwapAbi, errorName: "PoolNotOpen", args: [A.id, 2] }));
    const card = swapCard(swapState({ prepared: { plan, sim: { ok: false, planId: plan.id, block: 9n, kind: "revert", reason: "x", error } } }));
    expect(card.check).toMatchObject({ tone: "stop", title: "The pool is narrowed" });
    expect(card.simulation).toBe("failed");
  });
  it("puts what stops the card first", () => {
    expect(checkFor({ ...swapState(), gate: { state: "hold", title: "No route" } } as Shared, () => ({ ok: { title: "", items: "" }, detail: [] })).title).toBe("No route");
    expect(swapCard(swapState({ connected: false, prepared: null })).check?.tone).toBe("plain");
    expect(swapCard(swapState({ lacks: swapLacks({ ...wallet, usdc: 0n }, 10_000_000n) })).check).toMatchObject({ tone: "stop", title: "Not enough test USDC" });
    expect(swapCard(swapState({ stale: true })).simulation).toBe("pending");
    expect(simulationState({ ...swapState(), prepared: { plan, sim: passed({ id: "0x01" }) } } as Shared)).toBe("failed");
  });
  it("lists the pools left out, newest first, and stops a plan whose pool just left the route", () => {
    const later = board([narrowed(0, 3), narrowed(1, 9), pool(2)]);
    expect(leftOutLines(later).map((l) => l.line)).toEqual(["Narrowed · 3 s ago", "Narrowed · 9 s ago"]);
    expect(planStop(plan.facts, later)).toBe("Pool A just changed (Narrowed, 3 s ago)");
    expect(planStop(plan.facts, b)).toBeNull();
    expect(planStop(plan.facts, board([B]))).toContain("not on the list");
  });
  it("reads amounts the way a person types them", () => {
    expect(parseUsdc("10")).toBe(10_000_000n);
    expect(parseUsdc(" 0.5 ")).toBe(500_000n);
    expect(parseUsdc("1.1234567")).toBeNull();
    expect([parseUsdc("0"), parseUsdc("-1"), parseUsdc("1e3"), parseUsdc("")]).toEqual([null, null, null, null]);
  });
});

describe("the owner's cards", () => {
  it("withdraw: asks each position for at least its principal at the pool's price, says so, and needs the positions read", () => {
    const held = [
      { id: 7n, tickLower: -202_220, tickUpper: -202_120, liquidity: 10n ** 12n },
      { id: 9n, tickLower: -202_320, tickUpper: -202_220, liquidity: 10n ** 12n },
    ];
    const action = { do: "withdraw", tokenIds: [7n, 9n] } as const;
    const out = buildOwnerPlan(PLATFORM, OWNER, action, A, { board: b, params: PARAMS, positions: held }, T);
    if (out.facts.action !== "withdraw") throw new Error("not a withdraw plan");
    expect(out.facts.mins).toEqual(held.map((h) => withdrawMin(h, A.sqrtPriceX96)));
    expect(out.facts.mins.every((m) => m.eth + m.usdc > 0n)).toBe(true);
    expect(() => buildOwnerPlan(PLATFORM, OWNER, action, A, { board: b, params: PARAMS, positions: held.slice(0, 1) }, T)).toThrow("position 9 was not read");
    const sim: Simulated = { ok: true, planId: out.id, block: 9n, ethDelta: 10n ** 15n, usdcDelta: 1_000_000n, gas: [200_000n], gasPrice: 10n };
    const card = ownerCard({ platform: PLATFORM, board: b, params: PARAMS, action, pool: A, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan: out, sim }, prepError: null, stale: false });
    const least = out.facts.mins.reduce((s, m) => ({ eth: s.eth + m.eth, usdc: s.usdc + m.usdc }), { eth: 0n, usdc: 0n });
    expect(least.eth > 0n && least.usdc > 0n).toBe(true);
    expect(card.receives?.note).toMatch(/^min [\d.]+ ETH \+ [\d.]+ USDC$/u);
    // A coin with no minimum is left out of the short note.
    const ethOnly = buildOwnerPlan(PLATFORM, OWNER, { do: "withdraw", tokenIds: [9n] }, A, { board: b, params: PARAMS, positions: [{ ...held[1], tickLower: -202_120, tickUpper: -202_020 }] }, T);
    const ethCard = ownerCard({ platform: PLATFORM, board: b, params: PARAMS, action: { do: "withdraw", tokenIds: [9n] }, pool: A, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan: ethOnly, sim: { ...sim, planId: ethOnly.id } }, prepError: null, stale: false });
    expect(ethCard.receives?.note).toMatch(/^min [\d.]+ ETH$/u);
    expect(card.check?.tone).toBe("ok");
    expect(JSON.stringify(card.check)).toContain("the principal at this price, less 1%");
  });
  it("open: starts at the first pool's price and sends exactly the watch fee read from the hook", () => {
    const open = buildOwnerPlan(PLATFORM, OWNER, { do: "open" }, null, { board: b, params: PARAMS }, T);
    expect(open.facts).toMatchObject({ action: "open", sqrtPriceX96: START_PRICE, fee: 500, watchFee: PARAMS.watchFee });
    const card = ownerCard({ platform: PLATFORM, board: b, params: PARAMS, action: { do: "open" }, pool: null, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan: open, sim: passed(open) }, prepError: null, stale: false });
    expect(card.sends).toMatchObject({ amount: "-0.0002", token: "ETH", note: "watch fee, to WatchTank" });
    expect(card.check).toMatchObject({ tone: "ok" });
    expect(card.route?.note).toBe("start 1,650.83 USDC/ETH");
  });
  it("keeps every route note short enough not to push a phone's page sideways (the note does not wrap)", () => {
    const actions = [{ do: "open" }, { do: "liquidity" }, { do: "fee", fee: 100_000 }, { do: "test" }] as const;
    for (const action of actions) {
      const plan = buildOwnerPlan(PLATFORM, OWNER, action, action.do === "open" ? null : A, { board: b, params: PARAMS }, T);
      const card = ownerCard({ platform: PLATFORM, board: b, params: PARAMS, action, pool: action.do === "open" ? null : A, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan, sim: passed(plan) }, prepError: null, stale: false });
      expect(card.route?.note?.length ?? 0, action.do).toBeLessThanOrEqual(24);
    }
    const test = buildOwnerPlan(PLATFORM, OWNER, { do: "test" }, A, { board: b, params: PARAMS }, T);
    const card = ownerCard({ platform: PLATFORM, board: b, params: PARAMS, action: { do: "test" }, pool: A, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan: test, sim: passed(test) }, prepError: null, stale: false });
    expect(card.route?.note).toBe("trial 1 USDC");
    expect(JSON.stringify(card.check)).toContain("loses at most 2.5%, and the fee is at most 1%");
  });
  it("a signed card keeps the name of the pool it was signed for when another pool is chosen", () => {
    const test = buildOwnerPlan(PLATFORM, OWNER, { do: "test" }, A, { board: b, params: PARAMS }, T);
    const hash = `0x${"ab".repeat(32)}` as const;
    const done = { kind: "done", hash, receipt: { status: "success", transactionHash: hash } as TransactionReceipt } as const;
    const card = ownerCard({ platform: PLATFORM, board: b, params: PARAMS, action: { do: "test" }, pool: B, phase: done, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan: test, sim: passed(test) }, prepError: null, stale: false });
    expect(card.title).toBe("Test Pool A");
    expect(card.route?.label).toMatch(/^Pool A · /u);
    expect(JSON.stringify(card.check)).toContain(`Pool A ${A.id}`);
    expect(JSON.stringify(card)).not.toContain("Pool B");
    // A plan's pool not on the board: no name rather than another pool's.
    const gone = ownerCard({ platform: PLATFORM, board: board([B]), params: PARAMS, action: { do: "test" }, pool: B, phase: done, gate: { state: "ok" }, connected: true, lacks: null, prepared: { plan: test, sim: passed(test) }, prepError: null, stale: false });
    expect(gone.title).toBe("Test your pool");
    expect(JSON.stringify(gone)).not.toContain("Pool B");
  });
  it("open: the first pool starts at the platform's first price; a later one copies it, or waits for it", () => {
    const first = buildOwnerPlan(PLATFORM, OWNER, { do: "open" }, null, { board: board([]), params: PARAMS }, T);
    expect(first.facts).toMatchObject({ action: "open", sqrtPriceX96: FIRST_START });
    const card = ownerCard({ platform: PLATFORM, board: board([]), params: PARAMS, action: { do: "open" }, pool: null, phase: { kind: "idle" }, gate: { state: "ok" }, connected: true, lacks: null, prepared: null, prepError: null, stale: false });
    expect(card.route?.note).toBe("start 1,650.83 USDC/ETH");
    expect(() => buildOwnerPlan(PLATFORM, OWNER, { do: "open" }, null, { board: board([pool(0, { sqrtPriceX96: 0n })]), params: PARAMS }, T)).toThrow(/starting price/u);
    expect(priceSource(board([pool(1)]))).toBeNull();
  });
  it("each step asks for one transaction, and two steps ask for none", () => {
    expect(actionOfStep("raise")).toEqual({ do: "fee", fee: 100_000 });
    expect(actionOfStep("restore")).toEqual({ do: "fee", fee: 500 });
    expect(actionOfStep("retest")).toEqual({ do: "test" });
    expect(actionOfStep("mark")).toBeNull();
    expect(actionOfStep("refuse")).toBeNull();
  });
  it("asks for test ETH before simulating when the wallet cannot pay", () => {
    expect(ownerLacks({ do: "liquidity" }, { ...wallet, eth: LIQUIDITY_ETH }, PARAMS)?.kind).toBe("no-gas");
    expect(ownerLacks({ do: "fee", fee: 1 }, { ...wallet, eth: PARAMS.watchFee * 2n }, PARAMS)).toBeNull();
    expect(ownerLacks({ do: "test" }, { ...wallet, eth: 0n }, PARAMS)?.kind).toBe("no-gas");
  });
  it("gives the wallet gas limits that leave the tank its gas on every deposit", () => {
    const fee = buildOwnerPlan(PLATFORM, OWNER, { do: "fee", fee: 100_000 }, A, { board: b, params: PARAMS }, T);
    const test = buildOwnerPlan(PLATFORM, OWNER, { do: "test" }, A, { board: b, params: PARAMS }, T);
    const sim = (p: { id: `0x${string}` }): Simulated => ({ ok: true, planId: p.id, block: 1n, ethDelta: 0n, usdcDelta: 0n, gas: [100_000n], gasPrice: 1n });
    expect(gasLimits({ plan: fee, sim: sim(fee) })).toEqual([660_000n]);
    expect(gasLimits({ plan: test, sim: sim(test) })).toEqual([210_000n]);
    // Opening and fee changes deposit the watch fee: whatever the call used, the tank still gets TANK_GAS_LEFT after the 63/64 rule.
    const open = buildOwnerPlan(PLATFORM, OWNER, { do: "open" }, null, { board: b, params: PARAMS }, T);
    for (const plan of [fee, open]) {
      for (const used of [21_000n, 150_000n, 600_000n]) {
        const [limit] = gasLimits({ plan, sim: { ok: true, planId: plan.id, block: 1n, ethDelta: 0n, usdcDelta: 0n, gas: [used], gasPrice: 1n } });
        expect(((limit! - used) * 63n) / 64n).toBeGreaterThanOrEqual(TANK_GAS_LEFT);
        expect(limit).toBeGreaterThanOrEqual(plan === open ? 700_000n : 600_000n);
      }
    }
    // A small simulation gets the interface's floors: 700k to open a pool, 600k to set a fee.
    const small = (plan: typeof fee) => gasLimits({ plan, sim: { ok: true, planId: plan.id, block: 1n, ethDelta: 0n, usdcDelta: 0n, gas: [21_000n], gasPrice: 1n } });
    expect([small(open), small(fee)]).toEqual([[700_000n], [600_000n]]);
  });
});

describe("contract refusals in words", () => {
  it("tells the two pool reasons apart", () => {
    expect(cancelledLine({ kind: "pool-marked", status: 2 })).toContain("mark was already there");
    expect(cancelledLine({ kind: "pool-changed" })).toContain("still on the way");
    expect(errorText({ name: "PoolChangeNotReported", args: [A.id, 2n, 1n] }).title).toContain("mark is on the way");
  });
  it("explains a failed test by its outcome, and names an unknown error", () => {
    const failed = decodeRevert(encodeErrorResult({ abi: testerAbi, errorName: "TestFailed", args: [A.id, 7, 0n] }))!;
    expect(errorText(failed).title).toBe("The test did not pass: the trial trade did not fill: add liquidity");
    expect(errorText({ name: "Whatever", args: [] }).title).toBe("The contract refused it (Whatever)");
  });
  it("says a withdrawal's minimum was missed because the price moved, and what to do", () => {
    const missed = decodeRevert(encodeErrorResult({ abi: positionManagerAbi, errorName: "MinimumAmountInsufficient", args: [10n, 9n] }))!;
    expect(errorText(missed).title).toBe("The pool's price moved past the card's minimum");
    expect(errorText(missed).next).toContain("sign again");
  });
  it("names the tank's gas floor as the deposit's, with what to do", () => {
    const low = decodeRevert(encodeErrorResult({ abi: tankAbi, errorName: "NeedMoreGas" }))!;
    expect(errorText(low)).toEqual({ title: "The gas limit was too low for the watch fee's deposit", next: "Press the button again and keep the gas limit the page gives your wallet." });
  });
});

describe("the watch", () => {
  const ok = { guardDebt: 0n, guardFunds: 5n, reflexDebt: 0n, reflexFunds: 5n };
  it("is stopped by a debt on either chain", () => {
    expect(watchLine(ok, false).tone).toBe("ok");
    expect(watchLine({ ...ok, guardDebt: 1n }, false)).toMatchObject({ tone: "stop", title: "Watch stopped: a pool that changes now is not swapped through" });
    expect(watchLine({ ...ok, reflexDebt: 1n }, false).tone).toBe("stop");
    expect(watchLine({ ...ok, reflexDebt: 1n }, false).detail).toContain("pays its own debt from the next lREACT the watch's faucet sends it, or anyone can call coverDebt()");
    expect(watchLine({ ...ok, guardDebt: 1n }, false).detail).not.toContain("lREACT");
    expect(watchLine({ ...ok, reflexFunds: 0n }, false).tone).toBe("warn");
    expect(watchLine({ ...ok, reflexDebt: null, reflexFunds: null }, false).title).toBe("Watch partly checked");
    expect(watchLine(null, true).title).toBe("Watch not checked");
  });
});

describe("whether a pool has passed the test", () => {
  const trace = (from: bigint, tested: boolean): PoolTrace => ({ poolId: A.id, changes: [], reopens: tested ? [{ tested: true } as never] : [], from, head: 100n, lasna: true });
  it("is known only when the read reaches its opening or finds a pass", () => {
    expect(passedOnce(trace(50n, true), 10n)).toBe(true);
    expect(passedOnce(trace(5n, false), 10n)).toBe(false);
    expect(passedOnce(trace(50n, false), 10n)).toBeNull();
    expect(passedOnce(null, 10n)).toBeNull();
    expect(fresh(3).mark.status).toBe(2);
  });
});

describe("a trace that trails the board", () => {
  const change = (n: number) => ({ change: { change: n } }) as never;
  const trace = (...numbers: number[]): PoolTrace => ({ poolId: A.id, changes: numbers.map(change), reopens: [], from: 0n, head: 100n, lasna: true });
  it("never puts an older change in the newest one's place", () => {
    // The fee was just raised (change 2); the logs were read before it and hold only the opening.
    expect(traceBehind(trace(1), null, 2)).toBe(true);
    expect(traceBehind(trace(2, 1), null, 2)).toBe(false);
    // Logs read after the board's own read are not behind.
    expect(traceBehind(trace(3, 2, 1), null, 2)).toBe(false);
  });
  it("leaves a change asked for by its transaction, an unknown board, and an empty read alone", () => {
    expect(traceBehind(trace(1), "0x01", 2)).toBe(false);
    expect(traceBehind(trace(1), null, null)).toBe(false);
    expect(traceBehind(trace(), null, 2)).toBe(false);
    expect(traceBehind(null, null, 2)).toBe(false);
  });
});

describe("small amounts and gaps", () => {
  it("says why a card has no cost, never a bare dash", async () => {
    const { costOf } = await import("./card");
    const plan = buildOwnerPlan(PLATFORM, OWNER, { do: "test" }, pool(0), { board: board([pool(0)]), params: PARAMS }, T);
    const failed = (kind: "unread" | "revert" | "moves"): Simulated => ({ ok: false, planId: plan.id, block: 1n, kind, reason: "r", error: null });
    expect(costOf(null)).toMatchObject({ total: "not estimated yet", items: [{ value: "after the simulation" }] });
    expect(costOf({ plan, sim: failed("revert") })).toMatchObject({ total: "not estimated", items: [{ value: "none: the simulation was refused" }] });
    expect(costOf({ plan, sim: failed("unread") }).items[0].value).toBe("none: the chain could not be read");
    expect(costOf({ plan, sim: failed("moves") }).items[0].value).toBe("none: the simulation did not match the plan");
  });
  it("says a fee too small for eight decimals is small, never 0", async () => {
    const { feeText } = await import("./card");
    expect(feeText(3n)).toBe("less than 0.00000001 ETH");
    expect(feeText(0n)).toBe("0 ETH");
    expect(feeText(12_000_000_000_000n)).toBe("0.000012 ETH");
  });
  it("does not repeat the seconds under a gap", async () => {
    const { tookDetail } = await import("./trace");
    expect(tookDetail({ blocks: 2, seconds: 2, precision: "s" })).toBe("2 blocks · whole-second block times");
    expect(tookDetail({ blocks: 1, seconds: 0.4, precision: "ms" })).toBe("1 block · block milliseconds");
    expect(tookDetail(null)).toBe("not measured");
  });
});


describe("a signed owner plan keeps its card", () => {
  it("knows the action from the plan's facts", async () => {
    const { actionOfFacts } = await import("./owner-view");
    const pool = `0x${"11".repeat(32)}` as const;
    expect(actionOfFacts({ action: "liquidity", poolId: pool } as never)).toEqual({ do: "liquidity" });
    expect(actionOfFacts({ action: "test", poolId: pool })).toEqual({ do: "test" });
    expect(actionOfFacts({ action: "fee", poolId: pool, oldFee: 500, fee: 100_000, watchFee: 1n })).toEqual({ do: "fee", fee: 100_000 });
    expect(actionOfFacts({ action: "withdraw", poolId: pool, tokenIds: [7n], mins: [{ eth: 1n, usdc: 2n }] })).toEqual({ do: "withdraw", tokenIds: [7n] });
    expect(actionOfFacts({ action: "swap" } as never)).toBeNull();
  });
});
