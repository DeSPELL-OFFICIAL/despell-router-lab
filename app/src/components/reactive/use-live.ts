"use client";

import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import { BOARD_POLL_MS, readBoard, readOwnPoolPositions, type Board } from "@/lib/reactive/board";
import { lasnaClient, logClient, readClient } from "@/lib/reactive/clients";
import { BASE_SEPOLIA_ID, type Platform, type PoolKey } from "@/lib/reactive/platform";
import { readPoolTrace, type PoolTrace } from "@/lib/reactive/pool-trace";
import { readOwnerPool, readParams, readWallet, readWatch } from "@/lib/reactive/reads";
import { LASNA_LOG_WINDOW, LOG_WINDOW } from "@/lib/reactive/rpc";

/*
  The page's reads, shared by every panel through react-query keys: the
  board every 2 seconds, the contracts' limits, the watch's money, the
  wallet, and one pool's recent trace. Each read has its own key, so two
  panels asking for the same thing make one request.
*/

export const keys = {
  board: (p: Platform, amountIn: bigint, extra: readonly number[] = []) => ["reactive-board", p.hook, amountIn.toString(), extra.join(",")] as const,
  ownPositions: (p: Platform, account: Address | null) => ["reactive-own-positions", p.hook, account] as const,
  params: (p: Platform) => ["reactive-params", p.hook] as const,
  watch: (p: Platform) => ["reactive-watch", p.tank] as const,
  wallet: (p: Platform, account: Address | null) => ["reactive-wallet", p.guardedSwap, account] as const,
  owner: (p: Platform, poolId: Hex | null, trial: bigint | null) => ["reactive-owner", p.tester, poolId, trial?.toString()] as const,
  trace: (p: Platform, poolId: Hex | null) => ["reactive-trace", p.hook, poolId] as const,
};

const NO_POSITIONS: readonly number[] = [];

/** Where the account's pools are on the hook, so the board reads them even among many pools. Empty while not needed. */
export function useOwnPositions(platform: Platform, account: Address | null): { positions: readonly number[] | null; failed: boolean } {
  const q = useQuery({ queryKey: keys.ownPositions(platform, account), queryFn: () => readOwnPoolPositions(readClient, platform, account!), enabled: account !== null, refetchInterval: 30_000, retry: 2 });
  const positions = account && q.data ? q.data : null;
  return { positions, failed: account !== null && positions === null && q.isError };
}

/** The chain's latest board for this amount, with the pools at `extra` positions too. A read from an older block than the last one is dropped. */
export function useBoard(platform: Platform, amountIn: bigint, extra: readonly number[] = NO_POSITIONS) {
  const last = useRef<Board | null>(null);
  const queryClient = useQueryClient();
  const read = useCallback(async () => {
    const board = await readBoard(readClient, platform, amountIn, last.current, Date.now, extra);
    const prev = last.current;
    if (prev && prev.amountIn === board.amountIn && board.block < prev.block) return prev;
    last.current = board;
    return board;
  }, [platform, amountIn, extra]);
  const q = useQuery({ queryKey: keys.board(platform, amountIn, extra), queryFn: read, refetchInterval: BOARD_POLL_MS, placeholderData: keepPreviousData, retry: 0 });
  /** Reads the board now, for the check right before a signature, and puts it on screen. */
  const fresh = useCallback(async () => {
    const board = await read();
    queryClient.setQueryData(keys.board(platform, amountIn, extra), board);
    return board;
  }, [read, queryClient, platform, amountIn, extra]);
  // While a new amount is read, the last board stays on screen; it may be for the old amount, and boardGate does not quote it.
  const board = q.data ?? null;
  return { board, failing: q.isError || (q.isFetched && q.failureCount > 0 && q.isRefetchError), error: q.error, fresh, receivedAt: q.dataUpdatedAt };
}

export function useParams(platform: Platform) {
  return useQuery({ queryKey: keys.params(platform), queryFn: () => readParams(readClient, platform), refetchInterval: 30_000, retry: 2 });
}

export function useWatch(platform: Platform) {
  return useQuery({ queryKey: keys.watch(platform), queryFn: () => readWatch(readClient, lasnaClient, platform), refetchInterval: 15_000, retry: 1 });
}

export function useWalletRead(platform: Platform, account: Address | null) {
  return useQuery({ queryKey: keys.wallet(platform, account), queryFn: () => readWallet(readClient, platform, account!), enabled: account !== null, refetchInterval: 6_000, retry: 1 });
}

export function useOwnerRead(platform: Platform, pool: { id: Hex; key: PoolKey } | null, trialUsdc: bigint | null, live: boolean) {
  return useQuery({
    queryKey: keys.owner(platform, pool?.id ?? null, trialUsdc),
    queryFn: () => readOwnerPool(readClient, platform, pool!, trialUsdc!),
    enabled: pool !== null && trialUsdc !== null,
    refetchInterval: live ? 3_000 : false,
    retry: 1,
  });
}

/** The pool's changes over the last window of blocks, each with its reaction and mark. */
export function usePoolTrace(platform: Platform, poolId: Hex | null, everyMs: number | false = 5_000) {
  return useQuery({
    queryKey: keys.trace(platform, poolId),
    queryFn: (): Promise<PoolTrace> =>
      readPoolTrace(
        {
          base: {
            getLogs: (q) => logClient.request({ method: "eth_getLogs", params: [{ address: q.address, topics: q.topics, fromBlock: `0x${q.fromBlock.toString(16)}`, toBlock: `0x${q.toBlock.toString(16)}` }] } as never) as never,
            head: () => logClient.getBlockNumber({ cacheTime: 0 }),
            window: LOG_WINDOW,
          },
          lasna: {
            getLogs: (q) => lasnaClient.request({ method: "eth_getLogs", params: [{ address: q.address, topics: q.topics, fromBlock: `0x${q.fromBlock.toString(16)}`, toBlock: `0x${q.toBlock.toString(16)}` }] } as never) as never,
            head: () => lasnaClient.getBlockNumber({ cacheTime: 0 }),
            window: LASNA_LOG_WINDOW,
          },
        },
        platform,
        poolId!,
      ),
    enabled: poolId !== null,
    refetchInterval: everyMs,
    retry: 1,
  });
}

/** Seconds since the epoch on this browser's clock, ticking once a second (never read while rendering). */
export function useClock(): number {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

export const RIGHT_CHAIN = BASE_SEPOLIA_ID;
