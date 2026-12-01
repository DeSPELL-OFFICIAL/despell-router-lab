import type { Hex } from "viem";

/*
  Why a transaction reverted. "Cancelled: the pool just changed" is said only
  when the contract's own error says so: the same call is replayed on the
  state the transaction ran on, and the error it returns is decoded.

  A block's own start state is its parent's end state. When the call already
  fails there with the pool error, that is the reason. When it passes there
  and fails only on the block's end state, the pool error is the reason only
  if that pool's mark landed in the same block at an earlier position than
  the transaction. Anything else is not confirmed, and is shown as such.
*/

export type Replayed =
  | { ok: true }
  /** The call reverted: the decoded error, or null when the node returned none we know. */
  | { ok: false; error: DecodedRevert | null };

export type DecodedRevert = { name: string; args: readonly unknown[] };

export type RevertVerdict =
  | { kind: "pool-not-open"; poolId: Hex; status: number }
  /** The contract's own error, by name: expired, too little received, ... */
  | { kind: "contract-error"; name: string; args: readonly unknown[] }
  | { kind: "not-confirmed"; why: string };

export type RevertDeps = {
  /** Replays the very same call on the state at the end of `block`. Rejects when the node cannot answer. */
  callAt: (block: bigint) => Promise<Replayed>;
  /** Positions (transaction index) in `block` of PoolGuard's marks of `poolId`. Rejects when the node cannot answer. */
  marksIn: (block: bigint, poolId: Hex) => Promise<readonly number[]>;
};

/** The contract's error name for "this pool is not open". */
export const POOL_NOT_OPEN = "PoolNotOpen";

const isPoolNotOpen = (r: Replayed): r is { ok: false; error: DecodedRevert } => !r.ok && r.error?.name === POOL_NOT_OPEN;

function poolVerdict(error: DecodedRevert): RevertVerdict {
  const [poolId, status] = error.args as readonly [Hex, number | bigint];
  return { kind: "pool-not-open", poolId, status: Number(status) };
}

export async function confirmRevert(tx: { block: bigint; index: number }, deps: RevertDeps): Promise<RevertVerdict> {
  let before: Replayed;
  try {
    before = await deps.callAt(tx.block - 1n);
  } catch {
    return { kind: "not-confirmed", why: "the state it ran on could not be read" };
  }
  if (isPoolNotOpen(before)) return poolVerdict(before.error);
  if (!before.ok) {
    return before.error ? { kind: "contract-error", name: before.error.name, args: before.error.args } : { kind: "not-confirmed", why: "the contract gave no error this page knows" };
  }
  try {
    const after = await deps.callAt(tx.block);
    if (isPoolNotOpen(after)) {
      const verdict = poolVerdict(after.error);
      const positions = verdict.kind === "pool-not-open" ? await deps.marksIn(tx.block, verdict.poolId) : [];
      if (positions.some((i) => i < tx.index)) return verdict;
      return { kind: "not-confirmed", why: "the pool was marked in the same block, but not shown to be before this transaction" };
    }
    if (!after.ok && after.error) return { kind: "contract-error", name: after.error.name, args: after.error.args };
  } catch {
    return { kind: "not-confirmed", why: "the state it ran on could not be read" };
  }
  return { kind: "not-confirmed", why: "the same call does not fail on the blocks around it" };
}
