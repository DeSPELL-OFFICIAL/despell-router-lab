import { BaseError, RawContractError, type Address, type Hex, type PublicClient } from "viem";
import { hookAbi, guardAbi } from "./abi";
import type { Platform } from "./platform";
import type { Plan } from "./plan";
import { confirmRevert, type Replayed, type RevertVerdict } from "./revert";
import { decodeRevert } from "./simulate";

/* Reads what confirmRevert needs: the same call replayed on past blocks, and the pool's events in a block. */

/** The revert data in a failed eth_call, or undefined when the failure carries none (then it may not be a revert). */
export function revertDataOf(error: unknown): Hex | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const raw = error.walk((e) => e instanceof RawContractError || typeof (e as { data?: unknown }).data === "string") as { data?: Hex | { data?: Hex } } | null;
  const data = typeof raw?.data === "object" ? raw.data?.data : raw?.data;
  return data && data !== "0x" ? data : undefined;
}

export type RevertClients = { past: Pick<PublicClient, "call" | "getTransaction">; logs: Pick<PublicClient, "getLogs"> };

export async function readRevert(clients: RevertClients, platform: Platform, plan: Plan, step: number, hash: Hex): Promise<RevertVerdict> {
  let at: { block: bigint; index: number };
  try {
    const tx = await clients.past.getTransaction({ hash });
    if (tx.blockNumber === null || tx.transactionIndex === null) return { kind: "not-confirmed", why: "the transaction's block could not be read" };
    at = { block: tx.blockNumber, index: tx.transactionIndex };
  } catch {
    return { kind: "not-confirmed", why: "the transaction's block could not be read" };
  }
  const { to, data, value } = plan.steps[step].tx;
  const account: Address = plan.account;
  return confirmRevert(at, {
    callAt: async (blockNumber): Promise<Replayed> => {
      try {
        await clients.past.call({ account, to, data, value, blockNumber });
        return { ok: true };
      } catch (error) {
        const reverted = revertDataOf(error);
        if (reverted === undefined) throw error;
        return { ok: false, error: decodeRevert(reverted) };
      }
    },
    eventsIn: async (block, poolId) => {
      const [changes, marks] = await Promise.all([
        clients.logs.getLogs({ address: platform.hook, event: FEE_UPDATED, args: { poolId }, fromBlock: block, toBlock: block }),
        clients.logs.getLogs({ address: platform.guard, event: MARKED, args: { poolId }, fromBlock: block, toBlock: block }),
      ]);
      return [...changes, ...marks].map((l) => l.transactionIndex);
    },
  });
}

const eventOf = <const N extends string>(abi: readonly { type: string; name?: string }[], name: N) => abi.find((x) => x.type === "event" && x.name === name)!;
const FEE_UPDATED = eventOf(hookAbi, "FeeUpdated") as Extract<(typeof hookAbi)[number], { type: "event"; name: "FeeUpdated" }>;
const MARKED = eventOf(guardAbi, "Marked") as Extract<(typeof guardAbi)[number], { type: "event"; name: "Marked" }>;
