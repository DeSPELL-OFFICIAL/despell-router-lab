import type { Hex } from "viem";
import { board, narrowed, ORIGIN_TX, pool, PLATFORM, T } from "@/lib/reactive/fixture";
import type { Board, Pool } from "@/lib/reactive/board";
import type { PoolTrace } from "@/lib/reactive/pool-trace";
import type { OwnerRead, Params } from "@/lib/reactive/reads";
import type { ChainReads, ToolContext, TxRead } from "./tools";

/* Test data only: the chain the chat's tests read. Nothing in the app imports this. */

export const PARAMS: Params = { watchFee: 200_000_000_000_000n, stableSeconds: 60, maxFee: 10_000, trialUsdc: 1_000_000n, maxLossBps: 250, unreportedAfter: 120 };

/** Pool A narrowed 3 s ago after its fee went to 10%, Pool B open and paying 0.0032 ETH. */
export const A = narrowed(0, 3);
export const B = pool(1, { pays: 3_200_000_000_000_000n });
export const BOARD = board([A, B]);

export const CHANGE_TX = ORIGIN_TX;
export const MARK_TX = `0x${"dd".repeat(32)}` as Hex;
export const SWAP_TX = `0x${"ee".repeat(32)}` as Hex;

/** Pool A's trace: the fee change at block 8 and its mark at block 10, two whole seconds later. */
export const TRACE: PoolTrace = {
  poolId: A.id,
  changes: [
    {
      poolId: A.id,
      change: { tx: CHANGE_TX, block: 8n, logIndex: 0, at: T - 5, atMs: null, poolId: A.id, change: 2, oldFee: 500, newFee: 100_000 },
      detect: null,
      mark: { tx: MARK_TX, block: 10n, logIndex: 0, at: T - 3, atMs: null, poolId: A.id, change: 2, originTx: CHANGE_TX, kind: "marked", oldStatus: 0, newStatus: 2, reason: "fee_changed" },
      took: { blocks: 2, seconds: 2, precision: "s" },
    },
  ],
  reopens: [],
  from: 1n,
  head: 12n,
  lasna: false,
};

export function fakeReads(over: Partial<ChainReads> & { pools?: Pool[]; ownerRead?: OwnerRead; txRead?: TxRead } = {}): ChainReads {
  const b = (amountIn: bigint): Board => ({ ...(over.pools ? board(over.pools) : BOARD), amountIn });
  return {
    board: async (amountIn) => b(amountIn),
    params: async () => PARAMS,
    owner: async () => over.ownerRead ?? { preview: { outcome: "Passed", retryAt: null, lossBps: 0 }, fillsTrial: true, trialOut: 1n, block: 10n },
    trace: async () => TRACE,
    tx: async () => over.txRead ?? { found: false },
    ...over,
  };
}

export const ctxWith = (over: Partial<ToolContext> = {}): ToolContext => ({ platform: PLATFORM, rehearsal: null, reads: fakeReads(), account: null, recentTx: null, ...over });
