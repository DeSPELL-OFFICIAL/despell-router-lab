import { describe, expect, it } from "vitest";
import { stringToHex } from "viem";
import { bestQuote, BOARD_MAX_AGE_MS, boardGate, holdsOwnPools, isOpenPool, leftOutPools, newlyOut, ownPool, pagesFor, poolName, quotable, readBoard, readOwnPoolPositions, shownOwnPool, stateLine, usdcPerEth, type BoardClient, type Pool } from "./board";
import { board, fresh, HOOK, narrowed, OWNER, PLATFORM, pool, T } from "./fixture";
import { DYNAMIC_FEE, ETH, poolIdOf, USDC, type PoolKey } from "./platform";

describe("pool ids", () => {
  it("are the hash of the key, as on chain (the first test pool)", () => {
    const firstTestPoolId = "0xfbce48fa376e45019cf2c5d4afbe45e0fbf19dd3ad442162431aad7519adbbb4";
    expect(poolIdOf({ currency0: ETH, currency1: USDC, fee: DYNAMIC_FEE, tickSpacing: 10, hooks: HOOK })).toBe(firstTestPoolId);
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
    // The amount typed now: a board for another amount waits, and text that is not an amount holds.
    expect(boardGate(open, false, 1_000, false, open.amountIn)).toEqual({ state: "ok" });
    expect(boardGate(open, false, 1_000, false, open.amountIn * 2n)).toEqual({ state: "pending", label: "a quote for this amount" });
    expect(boardGate(open, false, 1_000, false, null)).toMatchObject({ state: "hold", title: "Enter an amount" });
    expect(boardGate(null, false, 1_000, false, null)).toMatchObject({ state: "hold", title: "Enter an amount" });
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
  it("reads the first pools, and the newest ones when there are many", () => {
    expect(pagesFor(0)).toEqual([{ start: 0, count: 50 }]);
    expect(pagesFor(50)).toEqual([{ start: 0, count: 50 }]);
    expect(pagesFor(51)).toEqual([
      { start: 0, count: 10 },
      { start: 11, count: 40 },
    ]);
    // A visitor's own pools between the two are read one by one, once each; those already read are not asked again.
    expect(pagesFor(100, [33, 5, 20, 70, 20])).toEqual([
      { start: 0, count: 10 },
      { start: 20, count: 1 },
      { start: 33, count: 1 },
      { start: 60, count: 40 },
    ]);
    expect(pagesFor(40, [20])).toEqual([{ start: 0, count: 50 }]);
  });
});

describe("reading the board", () => {
  type Call = { functionName: string; args?: readonly unknown[] };
  /** A chain with these pools, one eth_call at a time. */
  function chain(pools: () => Pool[], over: (c: Call) => { status: "failure"; error: Error } | null = () => null) {
    const calls: Call[][] = [];
    const answer = (c: Call): unknown => {
      const all = pools();
      const byId = () => all.find((p) => p.id === c.args?.[0])!;
      switch (c.functionName) {
        case "getBlockNumber":
          return 77n;
        case "getCurrentBlockTimestamp":
          return BigInt(T);
        case "poolCount":
          return BigInt(all.length);
        case "pools": {
          const [start, count] = c.args as [bigint, bigint];
          return all.slice(Number(start), Number(start + count)).map((p) => ({ poolId: p.id, key: p.key, owner: p.owner, change: BigInt(p.change), lastChangeAt: BigInt(p.changedAt), openedAtBlock: p.openedAtBlock, fee: p.lpFee }));
        }
        case "markOf": {
          const { mark } = byId();
          return { ...mark, change: BigInt(mark.change), reason: stringToHex(mark.reason, { size: 32 }), originTx: mark.originTx ?? `0x${"00".repeat(32)}` };
        }
        case "getSlot0":
          return [byId().sqrtPriceX96, byId().tick, 0, byId().lpFee];
        default: {
          const { poolKey } = c.args![0] as { poolKey: PoolKey };
          const { pays } = all.find((p) => p.id === poolIdOf(poolKey))!;
          if (pays === 0n) throw new Error("NotEnoughLiquidity");
          return [pays, 1n];
        }
      }
    };
    const client = {
      multicall: async ({ contracts }: { contracts: readonly Call[] }) => {
        calls.push([...contracts]);
        return contracts.map((c) => {
          const failed = over(c);
          if (failed) return failed;
          try {
            return { status: "success", result: answer(c) };
          } catch (error) {
            return { status: "failure", error };
          }
        });
      },
    } as unknown as BoardClient;
    return { client, calls };
  }

  it("takes two calls the first time and one after that, and reads back the same pools", async () => {
    const want = [pool(0), narrowed(1, 12), fresh(2)];
    const { client, calls } = chain(() => want);
    const first = await readBoard(client, PLATFORM, 10_000_000n, null, () => 5);
    expect(calls).toHaveLength(2);
    expect(first).toEqual({ block: 77n, timestamp: T, receivedAt: 5, amountIn: 10_000_000n, pools: want, total: 3 });
    const second = await readBoard(client, PLATFORM, 10_000_000n, first);
    expect(calls).toHaveLength(3);
    expect(second.pools).toEqual(want);
  });

  it("picks up a pool opened since the last read", async () => {
    let pools = [pool(0)];
    const { client } = chain(() => pools);
    const first = await readBoard(client, PLATFORM, 10_000_000n);
    pools = [pool(0), fresh(1)];
    expect((await readBoard(client, PLATFORM, 10_000_000n, first)).pools.map((p) => p.index)).toEqual([0, 1]);
  });

  it("with more than a page, reads the first pools and the newest ones", async () => {
    const pools = Array.from({ length: 63 }, (_, i) => pool(i));
    const { client } = chain(() => pools);
    const first = await readBoard(client, PLATFORM, 10_000_000n);
    expect([first.total, first.pools.length, first.pools[9].index, first.pools[10].index, first.pools[49].index]).toEqual([63, 50, 9, 23, 62]);
    const { client: again, calls } = chain(() => pools);
    await readBoard(again, PLATFORM, 10_000_000n, first);
    expect(calls).toHaveLength(1);
  });

  it("among many pools, finds the visitor's own wherever they are, and reads them with the rest", async () => {
    const someone = "0x00000000000000000000000000000000000000b0" as const;
    const pools = Array.from({ length: 80 }, (_, i) => pool(i, { owner: i === 20 || i === 70 ? OWNER : someone }));
    const { client, calls } = chain(() => pools);
    expect(await readOwnPoolPositions(client, PLATFORM, OWNER)).toEqual([20, 70]);
    expect(calls.map((c) => c.length)).toEqual([1, 2]);
    const read = await readBoard(client, PLATFORM, 10_000_000n, null, () => 5, [20, 70]);
    expect(read.pools.filter((p) => p.owner === OWNER).map((p) => p.index)).toEqual([20, 70]);
    expect(read.pools).toHaveLength(51);
    const few = chain(() => pools.slice(0, 3).map((p) => ({ ...p, owner: OWNER })));
    expect(await readOwnPoolPositions(few.client, PLATFORM, OWNER)).toEqual([0, 1, 2]);
    expect(few.calls).toHaveLength(2);
  });

  it("among many pools, the path waits until the visitor's own pools are on the board", async () => {
    const someone = "0x00000000000000000000000000000000000000b0" as const;
    const pools = Array.from({ length: 80 }, (_, i) => pool(i, { owner: i === 20 || i === 70 ? OWNER : someone }));
    const { client } = chain(() => pools);
    const many = await readBoard(client, PLATFORM, 10_000_000n, null, () => 5, []);
    expect(many.pools.some((p) => p.index === 20)).toBe(false);
    expect(holdsOwnPools(many, null)).toBe(false);
    expect(holdsOwnPools(many, [])).toBe(true);
    expect(holdsOwnPools(many, [20, 70])).toBe(false);
    const withOwn = await readBoard(client, PLATFORM, 10_000_000n, null, () => 5, [20, 70]);
    expect(holdsOwnPools(withOwn, [20, 70])).toBe(true);
    // Few pools: the board reads them all, so nothing has to be found first.
    expect(holdsOwnPools(board([pool(0), pool(1)]), null)).toBe(true);
  });

  it("shows as the visitor's own only one of theirs: the one chosen, or their newest", () => {
    const mine = [pool(1), pool(4)];
    expect(ownPool([], pool(1).id)).toBeNull();
    expect(ownPool(mine, null)?.index).toBe(4);
    expect(ownPool(mine, pool(1).id)?.index).toBe(1);
    // A stored id of someone else's pool (pool 9, not in `mine`) does not become theirs.
    expect(ownPool(mine, pool(9).id)?.index).toBe(4);
  });

  it("just after opening a pool, shows none of theirs until the board lists it, never an older one", () => {
    const me = "0x00000000000000000000000000000000000000a1" as const;
    const other = "0x00000000000000000000000000000000000000b2" as const;
    const before = [pool(1), pool(4)];
    const after = [...before, pool(7)];
    const opened = { account: me, id: pool(7).id, had: 2 };
    expect(shownOwnPool(before, null, null, me)).toEqual({ pool: before[1], waiting: false });
    // The receipt is in, the board is not: pool 4 (finished, offering to open another) is not shown in its place.
    expect(shownOwnPool(before, pool(7).id, opened, me)).toEqual({ pool: null, waiting: true });
    expect(shownOwnPool(after, pool(7).id, opened, me)).toEqual({ pool: after[2], waiting: false });
    // No id from the receipt: it waits for one more of theirs on the board.
    expect(shownOwnPool(before, null, { ...opened, id: null }, me).waiting).toBe(true);
    expect(shownOwnPool(after, null, { ...opened, id: null }, me).pool?.index).toBe(7);
    // Another account connected since: what this one opened does not hold it.
    expect(shownOwnPool(before, null, opened, other)).toEqual({ pool: before[1], waiting: false });
    expect(shownOwnPool([], null, opened, null)).toEqual({ pool: null, waiting: false });
  });

  it("a pool that cannot fill the amount pays 0; a mark that could not be read fails the read", async () => {
    const none = chain(() => [pool(0, { pays: 0n })]);
    expect((await readBoard(none.client, PLATFORM, 10_000_000n)).pools[0].pays).toBe(0n);
    for (const functionName of ["markOf", "getSlot0", "pools", "poolCount", "getBlockNumber"]) {
      const broken = chain(
        () => [pool(0)],
        (c) => (c.functionName === functionName ? { status: "failure", error: new Error("x") } : null),
      );
      await expect(readBoard(broken.client, PLATFORM, 10_000_000n), functionName).rejects.toThrow(/could not read/u);
    }
  });
});
