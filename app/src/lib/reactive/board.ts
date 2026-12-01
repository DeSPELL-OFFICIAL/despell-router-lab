import { hexToString, isAddressEqual, type Address, type Hex, type PublicClient } from "viem";
import { fmtFee, short } from "@/lib/swap/format";
import type { ContestGate } from "@/lib/swap/view";
import { guardAbi, hookAbi, quoterAbi, stateViewAbi } from "./abi";
import { UNISWAP, type Platform, type PoolKey } from "./platform";
import { ago, NARROWED, statusName, type StatusTone } from "./status";

/*
  The pools the page shows: every pool opened on the watched hook, each with
  its settings, its mark, and what it would pay for the amount on the card,
  all read at one block.

  A pool is in the route only while GuardedSwap would let a swap through it:
  its mark is below narrowed, and Reactive has reported its newest change. A
  pool that changed a moment ago is out before its mark lands.

  What the board says is only as good as its last read: an old or failing
  read turns the sign button off. The contract checks again inside the
  transaction, whatever the page says.
*/

export type Mark = {
  status: number;
  /** Block time of the mark in force, Unix seconds; 0 when it was never reported, or after a reopen. */
  markedAt: number;
  /** Block time the newest callback about the pool arrived; 0 when none did. */
  lastChangeAt: number;
  /** Number of the newest change Reactive reported (the hook counts them from 1). */
  change: number;
  originBlock: bigint;
  reason: string;
  /** The change behind the mark in force; null when there is none. */
  originTx: Hex | null;
};

export type Pool = {
  id: Hex;
  key: PoolKey;
  /** Position in the order the hook opened them. */
  index: number;
  owner: Address;
  openedAtBlock: bigint;
  /** The hook's newest change number, and its block time. */
  change: number;
  changedAt: number;
  lpFee: number;
  sqrtPriceX96: bigint;
  tick: number;
  mark: Mark;
  /** ETH this pool would pay for the board's amount, whatever its mark says; 0 when it cannot fill it. */
  pays: bigint;
};

export type Board = {
  block: bigint;
  /** That block's timestamp, Unix seconds. */
  timestamp: number;
  /** This browser's clock when the answer arrived, ms. */
  receivedAt: number;
  /** USDC units `pays` is for. */
  amountIn: bigint;
  pools: readonly Pool[];
  /** How many pools the hook has opened; more than `pools` when only some are read. */
  total: number;
};

export const BOARD_POLL_MS = 2_000;
/** Three polls missed. */
export const BOARD_MAX_AGE_MS = 6_000;
/** The first pools and the newest ones; the hook returns at most 50 a call. */
export const FIRST_POOLS = 10;
export const NEWEST_POOLS = 40;

/** Which pool positions to read when the hook has `total` of them. */
export function pagesFor(total: number): { start: number; count: number }[] {
  if (total <= FIRST_POOLS + NEWEST_POOLS) {
    const pages = [];
    for (let start = 0; start < total; start += 50) pages.push({ start, count: Math.min(50, total - start) });
    return pages;
  }
  return [
    { start: 0, count: FIRST_POOLS },
    { start: total - NEWEST_POOLS, count: NEWEST_POOLS },
  ];
}

const NO_TX = /^0x0{64}$/u;

function reasonText(reason: Hex): string {
  try {
    return hexToString(reason, { size: 32 });
  } catch {
    return "";
  }
}

/** Reads the board at one block. `amountIn`: USDC units each pool is asked a price for. */
export async function readBoard(client: PublicClient, platform: Platform, amountIn: bigint, nowMs: () => number = Date.now): Promise<Board> {
  const head = await client.getBlock({ blockTag: "latest" });
  const blockNumber = head.number;
  const total = Number(await client.readContract({ address: platform.hook, abi: hookAbi, functionName: "poolCount", blockNumber }));
  const pages = pagesFor(total);
  const views = (
    await Promise.all(
      pages.map(async ({ start, count }) => {
        const page = await client.readContract({ address: platform.hook, abi: hookAbi, functionName: "pools", args: [BigInt(start), BigInt(count)], blockNumber });
        return page.map((view, i) => ({ view, index: start + i }));
      }),
    )
  ).flat();
  if (views.length === 0) return { block: blockNumber, timestamp: Number(head.timestamp), receivedAt: nowMs(), amountIn, pools: [], total };
  const results = await client.multicall({
    blockNumber,
    contracts: views.flatMap(({ view }) => [
      { address: platform.guard, abi: guardAbi, functionName: "markOf", args: [view.poolId] } as const,
      { address: UNISWAP.stateView, abi: stateViewAbi, functionName: "getSlot0", args: [view.poolId] } as const,
      { address: UNISWAP.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{ poolKey: view.key, zeroForOne: false, exactAmount: amountIn, hookData: "0x" }] } as const,
    ]),
    // A pool that cannot fill the amount makes its quote revert; that is an answer. The other two must answer.
    allowFailure: true,
    batchSize: 0,
  });
  const pools = views.map(({ view, index }, i): Pool => {
    const [markR, slotR, quoteR] = results.slice(i * 3, i * 3 + 3);
    if (markR.status !== "success" || slotR.status !== "success") throw new Error(`could not read ${poolName(index)}`);
    const mark = markR.result as { status: number; markedAt: number; lastChangeAt: number; change: bigint; originBlock: bigint; reason: Hex; originTx: Hex };
    const [sqrtPriceX96, tick] = slotR.result as readonly [bigint, number, number, number];
    const pays = quoteR.status === "success" ? (quoteR.result as readonly [bigint, bigint])[0] : 0n;
    return {
      id: view.poolId,
      key: view.key,
      index,
      owner: view.owner,
      openedAtBlock: view.openedAtBlock,
      change: Number(view.change),
      changedAt: Number(view.lastChangeAt),
      lpFee: view.fee,
      sqrtPriceX96,
      tick,
      mark: {
        status: mark.status,
        markedAt: mark.markedAt,
        lastChangeAt: mark.lastChangeAt,
        change: Number(mark.change),
        originBlock: mark.originBlock,
        reason: reasonText(mark.reason),
        originTx: NO_TX.test(mark.originTx) ? null : mark.originTx,
      },
      pays,
    };
  });
  return { block: blockNumber, timestamp: Number(head.timestamp), receivedAt: nowMs(), amountIn, pools, total };
}

/** "Pool A" to "Pool Z" for the first 26, then "Pool #27". */
export function poolName(index: number): string {
  return index < 26 ? `Pool ${String.fromCharCode(65 + index)}` : `Pool #${index + 1}`;
}

export const sameId = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();
export const findPool = (board: Board | null, id: Hex | null | undefined) => (board && id ? board.pools.find((p) => sameId(p.id, id)) : undefined);
export const poolsOf = (board: Board | null, owner: Address | null) => (board && owner ? board.pools.filter((p) => isAddressEqual(p.owner, owner)) : []);

/** A change on chain that Reactive has not reported yet. */
export const isUnreported = (pool: Pool) => pool.change > pool.mark.change;
/** What GuardedSwap checks: the mark below narrowed, and the newest change reported. */
export const isOpenPool = (pool: Pool) => pool.mark.status < NARROWED && pool.change === pool.mark.change;

export type PoolState = { label: string; tone: StatusTone; detail: string | null };

/** The pool's state in words, with how old it is at the board's block. */
export function poolState(pool: Pool, boardTime: number): PoolState {
  const { mark } = pool;
  if (isOpenPool(pool)) return { label: statusName(mark.status), tone: mark.status === 0 ? "open" : "narrowed", detail: null };
  if (mark.status >= NARROWED) {
    const label = statusName(mark.status);
    const tone: StatusTone = mark.status === NARROWED ? "narrowed" : "blocked";
    if (mark.markedAt > 0) return { label, tone, detail: ago(boardTime - mark.markedAt) };
    return { label, tone, detail: "new, not tested yet" };
  }
  return { label: "Changed", tone: "narrowed", detail: pool.changedAt > 0 ? `mark not here yet · ${ago(boardTime - pool.changedAt)}` : "mark not here yet" };
}

export const stateLine = (pool: Pool, boardTime: number): string => {
  const { label, detail } = poolState(pool, boardTime);
  return detail ? `${label} · ${detail}` : label;
};

/** Open pools that can fill the amount. */
export const quotable = (board: Board) => board.pools.filter((p) => isOpenPool(p) && p.pays > 0n);

/** Pools that could fill the amount but are left out because of their mark, newest mark first. */
export const leftOutPools = (board: Board) =>
  board.pools.filter((p) => !isOpenPool(p) && p.pays > 0n).sort((a, b) => Math.max(b.mark.markedAt, b.changedAt) - Math.max(a.mark.markedAt, a.changedAt));

export type Quote = { pool: Pool; amountIn: bigint; expectedOut: bigint; block: bigint };

/** The open pool that pays the most; the earlier one on a tie. */
export function bestQuote(board: Board): Quote | null {
  const best = quotable(board).reduce<Pool | null>((a, b) => (a === null || b.pays > a.pays ? b : a), null);
  return best ? { pool: best, amountIn: board.amountIn, expectedOut: best.pays, block: board.block } : null;
}

export function boardGate(board: Board | null, failing: boolean, nowMs: number, signing = false): ContestGate {
  if (!board) return failing ? { state: "hold", title: "Could not read the pools", items: "· nothing is quoted until PoolGuard answers" } : { state: "pending", label: "the pools" };
  // While signing, the read right before each transaction decides, not the polling's age.
  if (failing || (!signing && nowMs - board.receivedAt > BOARD_MAX_AGE_MS)) return { state: "pending", label: "a fresh read of the pools" };
  if (board.pools.length === 0) return { state: "hold", title: "No pools yet", items: "· open one under My pool" };
  if (quotable(board).length === 0) {
    const marked = leftOutPools(board).length;
    return { state: "hold", title: "No route", items: marked > 0 ? `· ${marked === 1 ? "the pool that could fill this is" : `all ${marked} pools that could fill this are`} left out` : "· no pool can fill this amount" };
  }
  return { state: "ok" };
}

/** One line under a pool's name: fee and who opened it. */
export function poolFacts(pool: Pool, account: Address | null): string {
  const who = account && isAddressEqual(pool.owner, account) ? "yours" : `opened by ${short(pool.owner)}`;
  return `fee ${fmtFee(pool.lpFee)} · ${who}`;
}

/** Pools that left the route between two reads: what just happened, for the page's notices. */
export function newlyOut(before: Board | null, after: Board): Pool[] {
  if (!before) return [];
  return after.pools.filter((p) => {
    const old = findPool(before, p.id);
    return old !== undefined && isOpenPool(old) && !isOpenPool(p);
  });
}

/** USDC for one ETH at this pool's price (18 and 6 decimals). */
export function usdcPerEth(sqrtPriceX96: bigint): number | null {
  if (sqrtPriceX96 <= 0n) return null;
  const root = Number(sqrtPriceX96) / 2 ** 96;
  return root * root * 1e12;
}
