import { describe, expect, it } from "vitest";
import { bestQuote, BOARD_MAX_AGE_MS, boardGate, isOpenPool, leftOutPools, newlyOut, pagesFor, poolName, quotable, stateLine, usdcPerEth } from "./board";
import { board, fresh, HOOK, narrowed, pool, T } from "./fixture";
import { DYNAMIC_FEE, ETH, poolIdOf, USDC } from "./platform";

describe("pool ids", () => {
  it("are the hash of the key, as on chain (the first test pool)", () => {
    const key = { currency0: ETH, currency1: USDC, fee: DYNAMIC_FEE, tickSpacing: 10, hooks: HOOK };
    expect(poolIdOf(key)).toBe("0xfbce48fa376e45019cf2c5d4afbe45e0fbf19dd3ad442162431aad7519adbbb4");
  });
});

describe("which pools are in the route", () => {
  it("only those GuardedSwap would let through: mark below narrowed and the newest change reported", () => {
    expect(isOpenPool(pool(0))).toBe(true);
    expect(isOpenPool(pool(0, { mark: { status: 1 } }))).toBe(true);
    expect(isOpenPool(narrowed(0, 5))).toBe(false);
    expect(isOpenPool(pool(0, { mark: { status: 3 } }))).toBe(false);
    expect(isOpenPool(pool(0, { mark: { status: 9 } }))).toBe(false);
    // Changed a moment ago; the mark still says open.
    expect(isOpenPool(pool(0, { change: 2, mark: { change: 1 } }))).toBe(false);
    expect(isOpenPool(fresh(0))).toBe(false);
  });

  it("quotes the open pools that can fill the amount, and lists the ones left out, newest first", () => {
    const b = board([pool(0), narrowed(1, 50), pool(2, { pays: 0n }), narrowed(3, 5), narrowed(4, 1, { pays: 0n })]);
    expect(quotable(b).map((p) => p.index)).toEqual([0]);
    expect(leftOutPools(b).map((p) => p.index)).toEqual([3, 1]);
  });

  it("takes the open pool that pays the most, even when a marked one pays more", () => {
    const b = board([narrowed(0, 5, { pays: 9n }), pool(1, { pays: 5n }), pool(2, { pays: 7n }), pool(3, { pays: 7n })]);
    expect(bestQuote(b)?.pool.index).toBe(2);
    expect(bestQuote(board([narrowed(0, 5)]))).toBeNull();
  });

  it("scenario: A is narrowed after the fee goes up, and the quote moves to B", () => {
    const before = board([pool(0, { pays: 9n }), pool(1, { pays: 7n })]);
    expect(bestQuote(before)?.pool.index).toBe(0);
    const after = board([narrowed(0, 1, { pays: 8n }), pool(1, { pays: 7n })]);
    expect(bestQuote(after)?.pool.index).toBe(1);
    expect(newlyOut(before, after).map((p) => p.index)).toEqual([0]);
    expect(leftOutPools(after).map((p) => p.index)).toEqual([0]);
  });
});

describe("the board's gate", () => {
  const open = board([pool(0)]);
  it("opens only for a fresh read with a pool in the route", () => {
    expect(boardGate(open, false, 1_000)).toEqual({ state: "ok" });
    expect(boardGate(open, false, 1_000 + BOARD_MAX_AGE_MS + 1).state).toBe("pending");
    expect(boardGate(open, true, 1_000).state).toBe("pending");
    expect(boardGate(null, false, 1_000).state).toBe("pending");
    expect(boardGate(null, true, 1_000).state).toBe("hold");
  });
  it("age does not close it between a plan's transactions; a failing read still does", () => {
    expect(boardGate(open, false, 1_000 + BOARD_MAX_AGE_MS * 10, true)).toEqual({ state: "ok" });
    expect(boardGate(open, true, 1_000, true).state).toBe("pending");
  });
  it("says why there is no route", () => {
    expect(boardGate(board([narrowed(0, 5)]), false, 1_000)).toMatchObject({ state: "hold", title: "No route", items: "· the pool that could fill this is left out" });
    expect(boardGate(board([narrowed(0, 5), narrowed(1, 5)]), false, 1_000)).toMatchObject({ items: "· all 2 pools that could fill this are left out" });
    expect(boardGate(board([pool(0, { pays: 0n })]), false, 1_000)).toMatchObject({ items: "· no pool can fill this amount" });
    expect(boardGate(board([]), false, 1_000)).toMatchObject({ title: "No pools yet" });
  });
});

describe("what it says", () => {
  it("names pools by position", () => {
    expect([0, 25, 26].map(poolName)).toEqual(["Pool A", "Pool Z", "Pool #27"]);
  });
  it("ages a mark by the chain's clock, and never calls a change marked before it is", () => {
    expect(stateLine(pool(0), T)).toBe("Open");
    expect(stateLine(narrowed(0, 12), T)).toBe("Narrowed · 12 s ago");
    expect(stateLine(fresh(0), T)).toBe("Narrowed · new, not tested yet");
    expect(stateLine(pool(0, { change: 2, changedAt: T - 4, mark: { change: 1 } }), T)).toBe("Changed · mark not here yet · 4 s ago");
    expect(stateLine(pool(0, { mark: { status: 3, markedAt: T - 300 } }), T)).toBe("Blocked · 5 min ago");
  });
  it("reads the price", () => {
    const sqrt = BigInt(Math.floor(2 ** 96 * Math.sqrt(3000e6 / 1e18)));
    expect(usdcPerEth(sqrt)).toBeCloseTo(3000, 3);
    expect(usdcPerEth(0n)).toBeNull();
  });
  it("reads the first pools and the newest ones when there are many", () => {
    expect(pagesFor(0)).toEqual([]);
    expect(pagesFor(3)).toEqual([{ start: 0, count: 3 }]);
    expect(pagesFor(50)).toEqual([{ start: 0, count: 50 }]);
    expect(pagesFor(51)).toEqual([
      { start: 0, count: 10 },
      { start: 11, count: 40 },
    ]);
  });
});
