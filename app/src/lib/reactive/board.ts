import { isAddressEqual, type Address, type Hex, type PublicClient } from "viem";
import { fmtFee, short } from "@/lib/swap/format";
import type { ContestGate } from "@/lib/swap/view";
import { guardAbi, hookAbi, multicall3Abi, quoterAbi, stateViewAbi } from "./abi";
import { MULTICALL3, UNISWAP, type Platform, type PoolKey } from "./platform";
import { ago, NARROWED, statusName, type StatusTone } from "./status";
import { reasonText } from "./trace";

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
/** The hook returns at most this many a call. */
export const PAGE = 50;
/** With more pools than that: the first ones and the newest ones. */
export const FIRST_POOLS = 10;
export const NEWEST_POOLS = 40;

/** Which pool positions to read when the hook has `total` of them; `extra` positions (a visitor's own pools) too. */
export function pagesFor(total: number, extra: readonly number[] = []): { start: number; count: number }[] {
  if (total <= PAGE) return [{ start: 0, count: PAGE }];
  const newest = total - NEWEST_POOLS;
  const between = [...new Set(extra)].filter((i) => i >= FIRST_POOLS && i < newest).sort((a, b) => a - b);
  return [{ start: 0, count: FIRST_POOLS }, ...between.map((start) => ({ start, count: 1 })), { start: newest, count: NEWEST_POOLS }];
}

const NO_TX = /^0x0{64}$/u;

type View = { poolId: Hex; key: PoolKey; owner: Address; change: bigint; lastChangeAt: bigint; openedAtBlock: bigint; fee: number };
type RawMark = { status: number; markedAt: number; lastChangeAt: number; change: bigint; originBlock: bigint; reason: Hex; originTx: Hex };
type Ref = { id: Hex; key: PoolKey; index: number };

/** The part of a viem client the board needs. */
export type BoardClient = Pick<PublicClient, "multicall">;

/**
 * Reads the board: one eth_call, so everything on it is from one block. A pool the last board did not have takes a
 * second one, as does the first read. `amountIn`: USDC units each pool is asked a price for.
 */
/** `extra`: pool positions to read besides the first and newest ones, such as the visitor's own (see readOwnPoolPositions). */
export async function readBoard(
  client: BoardClient,
  platform: Platform,
  amountIn: bigint,
  previous: Board | null = null,
  nowMs: () => number = Date.now,
  extra: readonly number[] = [],
): Promise<Board> {
  let refs: readonly Ref[] = previous?.pools ?? [];
  let expected = previous?.total ?? 0;
  for (let round = 0; round < 4; round++) {
    const pages = pagesFor(expected, extra);
    const results = await client.multicall({
      multicallAddress: MULTICALL3,
      contracts: [
        { address: MULTICALL3, abi: multicall3Abi, functionName: "getBlockNumber" },
        { address: MULTICALL3, abi: multicall3Abi, functionName: "getCurrentBlockTimestamp" },
        { address: platform.hook, abi: hookAbi, functionName: "poolCount" },
        ...pages.map(({ start, count }) => ({ address: platform.hook, abi: hookAbi, functionName: "pools", args: [BigInt(start), BigInt(count)] }) as const),
        ...refs.flatMap(({ id, key }) => [
          { address: platform.guard, abi: guardAbi, functionName: "markOf", args: [id] } as const,
          { address: UNISWAP.stateView, abi: stateViewAbi, functionName: "getSlot0", args: [id] } as const,
          { address: UNISWAP.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{ poolKey: key, zeroForOne: false, exactAmount: amountIn, hookData: "0x" }] } as const,
        ]),
      ] as never,
      // A pool that cannot fill the amount makes its quote revert; that is an answer. Everything else must answer.
      allowFailure: true,
      batchSize: 0,
    });
    const answers = results as readonly ({ status: "success"; result: unknown } | { status: "failure"; error: Error })[];
    const must = <T>(i: number, what: string): T => {
      const r = answers[i];
      if (r?.status !== "success") throw new Error(`could not read ${what}`);
      return r.result as T;
    };
    const block = must<bigint>(0, "the block");
    const timestamp = Number(must<bigint>(1, "the block's time"));
    const total = Number(must<bigint>(2, "the pool count"));
    const views = pages.flatMap(({ start }, i) => must<readonly View[]>(3 + i, "the pool list").map((view, j) => ({ view, index: start + j })));
    const same = total === expected || (total <= PAGE && expected <= PAGE);
    if (!same || views.length !== refs.length || views.some(({ view }, i) => !sameId(view.poolId, refs[i].id))) {
      // Pools this read did not ask about. Ask again with them in.
      expected = total;
      if (same) refs = views.map(({ view, index }) => ({ id: view.poolId, key: view.key, index }));
      else refs = [];
      continue;
    }
    const at = 3 + pages.length;
    const pools = views.map(({ view, index }, i): Pool => {
      const mark = must<RawMark>(at + i * 3, `${poolName(index)}'s mark`);
      const [sqrtPriceX96, tick] = must<readonly [bigint, number, number, number]>(at + i * 3 + 1, `${poolName(index)}'s price`);
      const quote = answers[at + i * 3 + 2];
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
        pays: quote.status === "success" ? (quote.result as readonly [bigint, bigint])[0] : 0n,
      };
    });
    return { block, timestamp, receivedAt: nowMs(), amountIn, pools, total };
  }
  throw new Error("the pool list kept changing while it was read");
}

/**
 * Where `owner`'s pools are on the hook. With more pools than the board reads at once, the board reads these too:
 * without it, an owner whose pool is neither among the first nor the newest would not find it, and be offered to open
 * (and pay for) another.
 */
export async function readOwnPoolPositions(client: BoardClient, platform: Platform, owner: Address): Promise<number[]> {
  const call = async (contracts: readonly unknown[]) => {
    const answers = (await client.multicall({ multicallAddress: MULTICALL3, contracts: contracts as never, allowFailure: true, batchSize: 0 })) as readonly (
      | { status: "success"; result: unknown }
      | { status: "failure"; error: Error }
    )[];
    return answers.map((r) => {
      if (r.status !== "success") throw new Error("could not read the pool list");
      return r.result;
    });
  };
  const [count] = await call([{ address: platform.hook, abi: hookAbi, functionName: "poolCount" }]);
  const total = Number(count as bigint);
  const starts = Array.from({ length: Math.ceil(total / PAGE) }, (_, i) => i * PAGE);
  const pages = await call(starts.map((start) => ({ address: platform.hook, abi: hookAbi, functionName: "pools", args: [BigInt(start), BigInt(PAGE)] })));
  return pages.flatMap((page, i) => (page as readonly View[]).flatMap((view, j) => (isAddressEqual(view.owner, owner) ? [starts[i] + j] : [])));
}

/**
 * Whether the board shows every pool of a visitor whose pools are at `own` (null until they were read): all of them
 * when it reads every pool, else the ones read at those positions. Until it does, nothing says they have no pool, and
 * the watch fee for another one must not be asked for.
 */
export function holdsOwnPools(board: Board, own: readonly number[] | null): boolean {
  return board.total <= PAGE || (own !== null && own.every((i) => board.pools.some((p) => p.index === i)));
}

/** The pool to show as the visitor's own: the one they chose when it is theirs, else their newest. */
export function ownPool(mine: readonly Pool[], chosen: string | null): Pool | null {
  const kept = chosen ? mine.find((p) => sameId(p.id, chosen as Hex)) : undefined;
  return kept ?? mine.reduce<Pool | null>((a, b) => (a === null || b.index > a.index ? b : a), null);
}

/** A pool the visitor has just opened: who opened it, its id when the receipt gave one, and how many of theirs the board listed then. */
export type JustOpened = { account: Address; id: Hex | null; had: number };

/**
 * The visitor's own pool to show. Just after they open one, the board may not list it yet: until it does there is none
 * to show (`waiting`), never an older one of theirs, whose finished path would offer to open, and pay the watch fee for,
 * yet another. Without an id from the receipt, it waits for one more of theirs on the board.
 */
export function shownOwnPool(mine: readonly Pool[], chosen: string | null, opened: JustOpened | null, account: Address | null): { pool: Pool | null; waiting: boolean } {
  const pending = opened !== null && account !== null && isAddressEqual(opened.account, account);
  const listed = !pending || (opened.id !== null ? mine.some((p) => sameId(p.id, opened.id as Hex)) : mine.length > opened.had);
  return listed ? { pool: ownPool(mine, chosen), waiting: false } : { pool: null, waiting: true };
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

/**
 * Whether the card may quote. `wanted`, when given, is the amount typed now (null: the text is not an amount): a board
 * read for another amount, kept on screen while the new one is read, is never quoted.
 */
export function boardGate(board: Board | null, failing: boolean, nowMs: number, signing = false, wanted?: bigint | null): ContestGate {
  if (wanted === null) return { state: "hold", title: "Enter an amount", items: "· more than 0, with at most 6 decimals" };
  if (board && wanted !== undefined && board.amountIn !== wanted) return { state: "pending", label: "a quote for this amount" };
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
