import { getAddress, type Address, type Hex } from "viem";
import raw from "../../../../reactive/deployments/platform-latency-base-sepolia.json";

/*
  The platform's own measurement, taken when it was deployed: every fee change
  of the first visit, the reaction to it on Reactive Lasna and the mark on Base
  Sepolia, as the deployment script recorded them
  (reactive/deployments/platform-latency-base-sepolia.json). Fixed at build
  time; the proof page's history is the chain read live.
*/

export type MeasuredRun = {
  change: number;
  oldFee: number;
  newFee: number;
  /** "marked": the mark changed; "kept": the pool was already marked as the change asked. */
  result: "marked" | "kept";
  status: number;
  feeTx: Hex;
  reactionTx: Hex;
  markTx: Hex;
  /** Base Sepolia block times, change to mark: whole seconds, and the blocks between. */
  seconds: number;
  blocks: number;
};

export type PlatformLatency = {
  measuredAt: string;
  commit: string;
  hook: Address;
  guard: Address;
  reflex: Address;
  poolId: Hex;
  summary: { changes: number; reported: number; missing: number; medianSeconds: number; p90Seconds: number; minSeconds: number; maxSeconds: number; medianBlocks: number };
  runs: readonly MeasuredRun[];
};

type RawRun = (typeof raw.runs)[number];

function run(r: RawRun): MeasuredRun {
  if (r.result !== "marked" && r.result !== "kept") throw new Error(`latency record: change ${r.change} was ${r.result}`);
  return {
    change: r.change,
    oldFee: r.oldFee,
    newFee: r.newFee,
    result: r.result,
    status: r.status,
    feeTx: r.feeTx as Hex,
    reactionTx: r.reactive.tx as Hex,
    markTx: r.markTx as Hex,
    seconds: r.seconds,
    blocks: r.blocks,
  };
}

export function readLatency(record: typeof raw): PlatformLatency {
  if (record.schema !== "despell-platform-latency/1") throw new Error(`latency record: schema ${record.schema}`);
  return {
    measuredAt: record.measuredAt,
    commit: record.commit,
    hook: getAddress(record.origin.hook),
    guard: getAddress(record.destination.poolGuardV2),
    reflex: getAddress(record.reactive.poolReflexV2),
    poolId: record.origin.poolId as Hex,
    summary: record.summary,
    runs: record.runs.map(run),
  };
}

export const platformLatency = readLatency(raw);
