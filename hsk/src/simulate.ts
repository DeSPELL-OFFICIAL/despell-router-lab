/*
  Measuring one route at one block with eth_simulateV1.

  A route is two calls in one simulated block, run from the simulation address:
  approve(spender, sellAmount) on the sell token, then the route's own call. Each
  route gets its own request, so every route starts from the same state: the end
  of block N. `traceTransfers` makes the node report every ERC-20 Transfer and
  every native transfer (as a Transfer log from 0xEeee…EEeE, ERC-7528), and the
  measurement is read from those:

    out  = buy token received by the address, minus any it sent
    sold = sell token sent by the address, minus any it got back

  A route that sends more than sellAmount, or sends native coin, is not a fair
  comparison and counts as reverted (cause "overspent").
*/

import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { blockTag, rpcCall, RpcError, type RpcOptions } from "./rpc.ts";

const ERC20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function balanceOf(address owner) view returns (uint256)"]);

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** ERC-7528 native asset address; eth_simulateV1 traceTransfers logs native transfers under it. */
export const NATIVE_TRANSFER_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export type RouteLeg = {
  readonly from: Address;
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly sellAmount: bigint;
};

export type RouteCallInput = { readonly to: Address; readonly data: Hex; readonly value: bigint; readonly spender?: Address };

export type Measurement =
  /** `sent`: sell token that left the address (never more than sellAmount). */
  | { readonly kind: "ok"; readonly out: bigint; readonly sent: bigint; readonly gasUsed: number | null }
  | { readonly kind: "reverted"; readonly cause: "execution" | "overspent"; readonly reason: string; readonly gasUsed: number | null }
  | { readonly kind: "unavailable"; readonly blockUnavailable: boolean; readonly reason: string };

type SimLog = { address?: unknown; topics?: unknown; data?: unknown };
type SimCall = { status?: unknown; gasUsed?: unknown; logs?: unknown; error?: unknown };

function topicAddress(topic: unknown): string | null {
  return typeof topic === "string" && /^0x0{24}[0-9a-fA-F]{40}$/u.test(topic) ? `0x${topic.slice(26)}`.toLowerCase() : null;
}

/** Net amount of `token` that `owner` received across the logs. Null if a matching log cannot be read. */
export function netReceived(logs: readonly SimLog[], owner: string, token: string): bigint | null {
  const who = owner.toLowerCase();
  const asset = token.toLowerCase();
  let net = 0n;
  for (const log of logs) {
    if (typeof log.address !== "string" || log.address.toLowerCase() !== asset) continue;
    if (!Array.isArray(log.topics) || log.topics.length !== 3 || String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    const from = topicAddress(log.topics[1]);
    const to = topicAddress(log.topics[2]);
    if (from === null || to === null) return null;
    if (from !== who && to !== who) continue;
    if (typeof log.data !== "string" || !/^0x[0-9a-fA-F]{1,64}$/u.test(log.data)) return null;
    const amount = BigInt(log.data);
    if (to === who) net += amount;
    if (from === who) net -= amount;
  }
  return net;
}

function gasOf(call: SimCall | undefined): number | null {
  if (!call || typeof call.gasUsed !== "string" || !/^0x[0-9a-fA-F]{1,16}$/u.test(call.gasUsed)) return null;
  const gas = Number(BigInt(call.gasUsed));
  return Number.isSafeInteger(gas) ? gas : null;
}

function errorText(call: SimCall): string {
  const error = call.error;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
  return "execution reverted";
}

/** Reads one eth_simulateV1 result (one block of calls). Pure, so tests feed it recorded responses. */
export function readSimulation(leg: RouteLeg, result: unknown): Measurement {
  if (!Array.isArray(result) || result.length !== 1) return { kind: "unavailable", blockUnavailable: false, reason: "unexpected simulation result" };
  const block = result[0] as { calls?: unknown };
  const calls = Array.isArray(block?.calls) ? (block.calls as SimCall[]) : null;
  if (!calls || calls.length === 0) return { kind: "unavailable", blockUnavailable: false, reason: "simulation returned no calls" };
  const routeCall = calls.at(-1);
  const gasUsed = gasOf(routeCall);
  const failed = calls.find((call) => call.status !== "0x1");
  if (failed) return { kind: "reverted", cause: "execution", reason: errorText(failed).slice(0, 200), gasUsed };
  const logs = calls.flatMap((call) => (Array.isArray(call.logs) ? (call.logs as SimLog[]) : []));
  const out = netReceived(logs, leg.from, leg.buyToken);
  const sold = netReceived(logs, leg.from, leg.sellToken);
  const native = netReceived(logs, leg.from, NATIVE_TRANSFER_ADDRESS);
  if (out === null || sold === null || native === null) return { kind: "unavailable", blockUnavailable: false, reason: "could not read transfer logs" };
  if (-sold > leg.sellAmount || native < 0n) return { kind: "reverted", cause: "overspent", reason: "overspent", gasUsed };
  return { kind: "ok", out: out > 0n ? out : 0n, sent: sold < 0n ? -sold : 0n, gasUsed };
}

/** The calls of one route: exact-amount approval, then the route. Also used by the swap card for the person's wallet. */
export function routeCalls(leg: RouteLeg, call: RouteCallInput): { to: Address; data: Hex; value: bigint }[] {
  const approve = {
    to: getAddress(leg.sellToken),
    data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [getAddress(call.spender ?? call.to), leg.sellAmount] }),
    value: 0n,
  };
  return [approve, { to: getAddress(call.to), data: call.data, value: call.value }];
}

/** Measures one route at `block` (a number, or "latest"). Never throws. */
export async function measureRoute(rpc: RpcOptions, leg: RouteLeg, call: RouteCallInput, block: bigint | "latest"): Promise<Measurement> {
  const calls = routeCalls(leg, call).map((c) => ({ from: getAddress(leg.from), to: c.to, data: c.data, value: `0x${c.value.toString(16)}` }));
  try {
    const result = await rpcCall(rpc, "eth_simulateV1", [
      { blockStateCalls: [{ calls }], traceTransfers: true, validation: false },
      block === "latest" ? "latest" : blockTag(block),
    ]);
    return readSimulation(leg, result);
  } catch (error) {
    const rpcError = error instanceof RpcError ? error : new RpcError("simulation failed", false);
    return { kind: "unavailable", blockUnavailable: rpcError.blockUnavailable, reason: rpcError.message };
  }
}

export type BalanceRead = { readonly ok: true; readonly balance: bigint } | { readonly ok: false; readonly blockUnavailable: boolean; readonly reason: string };

/** ERC-20 balance at a block. Also the first check that the node still has that block's state. */
export async function readBalance(rpc: RpcOptions, token: Address, owner: Address, block: bigint | "latest"): Promise<BalanceRead> {
  try {
    const result = await rpcCall(rpc, "eth_call", [
      { to: getAddress(token), data: encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [getAddress(owner)] }) },
      block === "latest" ? "latest" : blockTag(block),
    ]);
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(result)) return { ok: false, blockUnavailable: false, reason: "balance is not a uint256" };
    return { ok: true, balance: BigInt(result) };
  } catch (error) {
    const rpcError = error instanceof RpcError ? error : new RpcError("balance read failed", false);
    return { ok: false, blockUnavailable: rpcError.blockUnavailable, reason: rpcError.message };
  }
}

/**
  The block the seller promises against: the node's latest minus two. Public
  endpoints sit behind load balancers whose nodes can be a block or two apart;
  a block every node already has keeps the buyer's later reads answerable.
*/
export async function promiseBlock(rpc: RpcOptions): Promise<bigint | null> {
  try {
    const result = await rpcCall(rpc, "eth_blockNumber", []);
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{1,16}$/u.test(result)) return null;
    const latest = BigInt(result);
    return latest > 2n ? latest - 2n : null;
  } catch {
    return null;
  }
}
