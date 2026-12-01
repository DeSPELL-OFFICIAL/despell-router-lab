import { getAddress, type Address } from "viem";
import type { Board, Mark, Pool } from "./board";
import { sqrtPriceAtTick } from "./ticks";
import { DYNAMIC_FEE, ETH, poolIdOf, USDC, type Platform } from "./platform";

/* Test data only: pools and a board the tests build their cases from. Nothing in the app imports this. */

export const HOOK = getAddress("0x18813Bc0B1954490e751e6800Ae5E9d8C5D09000");
export const OWNER: Address = getAddress("0x1111111111111111111111111111111111111111");
export const T = 1_795_700_000;

export const PLATFORM: Platform = {
  hook: HOOK,
  guard: getAddress("0x2222222222222222222222222222222222222222"),
  guardedSwap: getAddress("0x3333333333333333333333333333333333333333"),
  tester: getAddress("0x4444444444444444444444444444444444444444"),
  tank: getAddress("0x5555555555555555555555555555555555555555"),
  reflex: getAddress("0x6666666666666666666666666666666666666666"),
  fromBlock: 1n,
  lasnaFromBlock: 1n,
};

/** 1650.83 USDC for one ETH. */
export const START_PRICE = sqrtPriceAtTick(-202_230);

export const ORIGIN_TX = `0x${"cc".repeat(32)}` as const;

export type PoolCase = Partial<Omit<Pool, "mark">> & { mark?: Partial<Mark> };

/** An open, reported pool that pays 0.0033 ETH, unless the case says otherwise. */
export function pool(index: number, { mark, ...over }: PoolCase = {}): Pool {
  const key = { currency0: ETH, currency1: USDC, fee: DYNAMIC_FEE, tickSpacing: 60 + index, hooks: HOOK };
  const change = over.change ?? 1;
  return {
    id: poolIdOf(key),
    key,
    index,
    owner: OWNER,
    openedAtBlock: 5n,
    change,
    changedAt: T - 1000,
    lpFee: 500,
    sqrtPriceX96: 4_339_505_179_874_779_489_431_521n,
    tick: -196_256,
    pays: 3_300_000_000_000_000n,
    ...over,
    mark: { status: 0, markedAt: 0, lastChangeAt: T - 900, change, originBlock: 5n, reason: "fee_changed", originTx: null, ...mark },
  };
}

/** A pool Reactive narrowed `seconds` ago after a change. */
export const narrowed = (index: number, seconds: number, over: PoolCase = {}): Pool =>
  pool(index, { change: 2, changedAt: T - seconds - 1, lpFee: 100_000, ...over, mark: { status: 2, markedAt: T - seconds, lastChangeAt: T - seconds, change: over.change ?? 2, originTx: ORIGIN_TX, ...over.mark } });

/** A pool just opened: narrowed, never reported. */
export const fresh = (index: number, over: PoolCase = {}): Pool => pool(index, { pays: 0n, ...over, mark: { status: 2, markedAt: 0, lastChangeAt: 0, change: 0, reason: "", originTx: null, ...over.mark } });

export const board = (pools: Pool[], over: Partial<Board> = {}): Board => ({ block: 10n, timestamp: T, receivedAt: 1_000, amountIn: 10_000_000n, pools, total: pools.length, ...over });
