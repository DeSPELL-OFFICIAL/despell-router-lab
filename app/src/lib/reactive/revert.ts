import type { Hex } from "viem";

/*
  Why a swap reverted. "Cancelled: the pool just changed" is said only when
  the contract's own error says so: the same call is replayed on the state
  the transaction ran on, and the error it returns is decoded.

  GuardedSwap has two errors for it. PoolNotOpen: the pool's mark was there.
  PoolChangeNotReported: the pool had changed and its mark was still on the
  way.

  A block's own start state is its parent's end state. When the call already
  fails there with one of the two, that is the reason. When it passes there
  and fails only on the block's end state, it is the reason only if a change
  or a mark of that pool is in the same block at an earlier position than the
  transaction. Anything else is not confirmed, and is shown as such.
*/

export type DecodedRevert = { name: string; args: readonly unknown[] };

export type Replayed =
  | { ok: true }
  /** The call reverted: the decoded error, or null when the node returned none we know. */
  | { ok: false; error: DecodedRevert | null };

export type RevertVerdict =
  | { kind: "pool-marked"; poolId: Hex; status: number }
  | { kind: "pool-changed"; poolId: Hex; change: number; reported: number }
  /** The contract's own error, by name: expired, too little received, ... */
  | { kind: "contract-error"; name: string; args: readonly unknown[] }
  | { kind: "not-confirmed"; why: string };

type PoolVerdict = Extract<RevertVerdict, { poolId: Hex }>;

export type RevertDeps = {
  /** Replays the very same call on the state at the end of `block`. Rejects when the node cannot answer. */
  callAt: (block: bigint) => Promise<Replayed>;
  /** Positions (transaction index) in `block` of the pool's changes (hook) and marks (PoolGuard). Rejects when the node cannot answer. */
  eventsIn: (block: bigint, poolId: Hex) => Promise<readonly number[]>;
};

/** The two errors that say the pool changed under the swap, as a verdict; null for any other. */
export function poolVerdict(error: DecodedRevert | null): PoolVerdict | null {
  if (error?.name === "PoolNotOpen") {
    const [poolId, status] = error.args as readonly [Hex, number | bigint];
    return { kind: "pool-marked", poolId, status: Number(status) };
  }
  if (error?.name === "PoolChangeNotReported") {
    const [poolId, change, reported] = error.args as readonly [Hex, bigint, bigint];
    return { kind: "pool-changed", poolId, change: Number(change), reported: Number(reported) };
  }
  return null;
}

const NOT_READ = "the state it ran on could not be read";

export async function confirmRevert(tx: { block: bigint; index: number }, deps: RevertDeps): Promise<RevertVerdict> {
  let before: Replayed;
  try {
    before = await deps.callAt(tx.block - 1n);
  } catch {
    return { kind: "not-confirmed", why: NOT_READ };
  }
  if (!before.ok) {
    const pool = poolVerdict(before.error);
    if (pool) return pool;
    return before.error ? { kind: "contract-error", name: before.error.name, args: before.error.args } : { kind: "not-confirmed", why: "the contract gave no error this page knows" };
  }
  try {
    const after = await deps.callAt(tx.block);
    if (after.ok) return { kind: "not-confirmed", why: "the same call does not fail on the blocks around it" };
    const pool = poolVerdict(after.error);
    if (pool) {
      const positions = await deps.eventsIn(tx.block, pool.poolId);
      if (positions.some((i) => i < tx.index)) return pool;
      return { kind: "not-confirmed", why: "the pool changed in the same block, but not shown to be before this transaction" };
    }
    if (after.error) return { kind: "contract-error", name: after.error.name, args: after.error.args };
    return { kind: "not-confirmed", why: "the contract gave no error this page knows" };
  } catch {
    return { kind: "not-confirmed", why: NOT_READ };
  }
}
