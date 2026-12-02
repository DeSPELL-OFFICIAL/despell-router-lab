import { keccak256 } from "viem";
import operatorBlocksJson from "@despell-lab/xlayer/cards/196/operator-blocks.json";
import seededCardJson from "@despell-lab/xlayer/cards/196/0xe3be6a0137f1b0602fc1a4841686f43b340a5082.json";
import { parseCard, type PoolCard } from "@despell-lab/xlayer/src/patrol/card.ts";
import { parseOperatorBlocks, patrolPool, type LivePatrol, type OperatorBlocks } from "@despell-lab/xlayer/src/patrol/live.ts";
import { httpJsonRpc, RpcUnavailable, type JsonRpc } from "@despell-lab/xlayer/src/patrol/rpc.ts";
import type { PublicClient } from "viem";
import { X_LAYER, type CircuitDeployment } from "./circuit";
import { readCircuit, type CircuitAnswer } from "./xlayer-eval";

/*
  The live judgment of an X Layer pool, run in the visitor's browser: one
  patrol step (xlayer/src/patrol/live.ts) reads the pool at one block, runs
  the virtual round trips, compares them with the pool's committed card
  (xlayer/cards/196/) and builds the circuit's 27 input pins; then the
  circuit taped out on X Layer is asked for its judgment of those pins
  (`eval`). Both go to the public RPCs; no key, no transaction, no server of
  ours in between.

  The card is the one committed in the repository. The site does not write
  it: a person refreshes it with `pnpm -C xlayer patrol --write`.
*/

/** A pool the platform trades through, with its committed card. */
export type LivePool = { card: PoolCard; label: string };

/** Uniswap v3 WOKB/USD₮0 0.05% on X Layer, the pool the swap card trades through (DES-835). */
export const SEEDED_POOL: LivePool = { card: parseCard(seededCardJson), label: "WOKB/USD₮0 0.05% · Uniswap v3" };

export const LIVE_POOLS: readonly LivePool[] = [SEEDED_POOL];

/** The operator blocks committed beside the cards. */
export const OPERATOR_BLOCKS: OperatorBlocks = parseOperatorBlocks(operatorBlocksJson);

/** The pool with a committed card at `address` (any case), or null. */
export function livePoolFor(address: string): LivePool | null {
  return LIVE_POOLS.find((p) => p.card.pool === address.toLowerCase()) ?? null;
}

/** One RPC request may take this long before it counts as not read. */
export const RPC_TIMEOUT_MS = 10_000;

/** Ask each RPC in turn: only "not read" moves on to the next; a revert is an answer and comes back as it is. */
export function fallbackRpc(rpcs: readonly JsonRpc[]): JsonRpc {
  return async (method, params) => {
    let last: unknown = new RpcUnavailable(`${method}: no RPC`);
    for (const rpc of rpcs) {
      try {
        return await rpc(method, params);
      } catch (error) {
        if (!(error instanceof RpcUnavailable)) throw error;
        last = error;
      }
    }
    throw last;
  };
}

let rpc: JsonRpc | null = null;

/** The patrol's JSON-RPC over X Layer's public RPCs, each request with a timeout. */
export function xLayerJsonRpc(): JsonRpc {
  rpc ??= fallbackRpc(
    X_LAYER.rpcUrls.map((url) => httpJsonRpc(url, (target, init) => fetch(target, { ...init, signal: AbortSignal.timeout(RPC_TIMEOUT_MS) }))),
  );
  return rpc;
}

/** One live judgment: the patrol step and the circuit's answer on X Layer for its pins. */
export type LiveReading = { step: LivePatrol; circuit: CircuitAnswer; nowMs: number; amountRaw: bigint };

/**
 * Read `pool` now and ask the circuit. Throws when X Layer was not read (the RPCs failed or timed out); a circuit
 * that is not there or not this one comes back as a refused answer.
 */
export async function readLive(
  pool: LivePool,
  amountRaw: bigint,
  deps: { rpc: JsonRpc; client: PublicClient; deployment: CircuitDeployment; nowMs: number; blocks?: OperatorBlocks },
): Promise<LiveReading> {
  const step = await patrolPool(deps.rpc, (data) => keccak256(data), pool.card, { nowMs: deps.nowMs, blocks: deps.blocks ?? OPERATOR_BLOCKS, amountRaw });
  const circuit = await readCircuit(deps.client, deps.deployment, step.input);
  return { step, circuit, nowMs: deps.nowMs, amountRaw };
}
