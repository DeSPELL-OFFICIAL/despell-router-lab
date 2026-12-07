import { decodeEventLog, decodeFunctionData, encodeFunctionData, getAddress, isAddressEqual, type Address, type Hex, type TransactionReceipt } from "viem";
import { erc20Abi, guardedSwapAbi } from "./abi";
import { findPool, poolName, sameId, type Board, type Quote } from "./board";
import { DEADLINE_SECONDS, makePlan, unexpected, type Plan, type Step, type SwapFacts } from "./plan";
import { DYNAMIC_FEE, ETH, poolIdOf, USDC, type Platform, type PoolKey } from "./platform";

/*
  The trader's transactions: at most one USDC approval, for exactly this
  swap's amount, to GuardedSwap; then GuardedSwap.swapExactIn. GuardedSwap
  pays only its caller and takes USDC only from its caller, so the signer is
  the recipient by construction; the card still decodes and states it.

  The card reads every value it shows back from the bytes (decodeSwapPlan).
  Anything else than these exact shapes throws instead of being shown.
*/

export const SLIPPAGE_BPS = 50;

export type Wallet = { account: Address; usdc: bigint; eth: bigint; allowance: bigint };

export const minOutFor = (expectedOut: bigint, slippageBps = SLIPPAGE_BPS) => (expectedOut * BigInt(10_000 - slippageBps)) / 10_000n;

export function swapStep(platform: Platform, key: PoolKey, amountIn: bigint, minOut: bigint, deadline: number): Step {
  const data = encodeFunctionData({ abi: guardedSwapAbi, functionName: "swapExactIn", args: [key, false, amountIn, minOut, BigInt(deadline)] });
  return { kind: "act", tx: { to: platform.guardedSwap, data, value: 0n } };
}

export function buildSwapPlan(platform: Platform, quote: Quote, wallet: Wallet, nowSec: number): Plan<SwapFacts> {
  const account = getAddress(wallet.account);
  const { pool, amountIn, expectedOut, block } = quote;
  if (amountIn <= 0n || expectedOut <= 0n) throw new Error("Empty quote");
  const minOut = minOutFor(expectedOut);
  if (minOut <= 0n) throw new Error("Minimum received rounds to zero");
  const deadline = nowSec + DEADLINE_SECONDS;
  const steps: Step[] = [];
  if (wallet.allowance < amountIn) {
    steps.push({ kind: "approve", tx: { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [platform.guardedSwap, amountIn] }), value: 0n } });
  }
  steps.push(swapStep(platform, pool.key, amountIn, minOut, deadline));
  return makePlan(account, deadline, steps, { action: "swap", poolId: pool.id, key: pool.key, amountIn, minOut, expectedOut, lpFee: pool.lpFee, block });
}

export type DecodedApprove = { kind: "approve"; spender: Address; amount: bigint };
export type DecodedSwap = {
  kind: "swap";
  to: Address;
  poolId: Hex;
  /** "Pool A", from the board. */
  poolName: string;
  amountIn: bigint;
  minOut: bigint;
  deadline: number;
  /** Who receives the ETH: GuardedSwap pays its caller, the signer. */
  recipient: Address;
};
export type DecodedSwapPlan = { approve: DecodedApprove | null; swap: DecodedSwap; signatures: number };

/**
 * Reads the plan back from its bytes and checks every value the card states: the contracts, the approval's spender
 * and amount, the pool key (our hook, ETH and USDC, the dynamic-fee flag, a pool the board lists), the direction, the
 * minimum and the deadline. `board`: the pools as last read; a pool it does not list is refused.
 */
export function decodeSwapPlan(platform: Platform, plan: Plan<SwapFacts>, board: Board): DecodedSwapPlan {
  const { steps, facts } = plan;
  if (steps.length < 1 || steps.length > 2) unexpected(`${steps.length} transactions`);
  for (const s of steps) if (s.tx.value !== 0n) unexpected(`sends ${s.tx.value} wei of ETH`);
  const last = steps[steps.length - 1];
  if (last.kind !== "act" || !isAddressEqual(last.tx.to, platform.guardedSwap)) unexpected("the last transaction is not GuardedSwap");
  const call = decodeFunctionData({ abi: guardedSwapAbi, data: last.tx.data });
  if (call.functionName !== "swapExactIn") unexpected(call.functionName);
  const [key, zeroForOne, amountIn, minOut, deadline] = call.args;
  if (!isAddressEqual(key.hooks, platform.hook)) unexpected(`pool hook ${key.hooks}`);
  if (!isAddressEqual(key.currency0, ETH) || !isAddressEqual(key.currency1, USDC)) unexpected("pool currencies");
  if (key.fee !== DYNAMIC_FEE) unexpected(`pool fee flag ${key.fee}`);
  if (zeroForOne) unexpected("direction ETH -> USDC");
  if (amountIn !== facts.amountIn) unexpected(`amount ${amountIn}, the card says ${facts.amountIn}`);
  if (minOut !== facts.minOut || minOut <= 0n) unexpected(`minimum ${minOut}`);
  if (Number(deadline) !== plan.deadline) unexpected("deadline");
  const poolId = poolIdOf(key);
  if (!sameId(poolId, facts.poolId)) unexpected("pool differs from the quote");
  const listed = findPool(board, poolId);
  if (!listed) unexpected(`pool ${poolId.slice(0, 10)}… is not on the watched hook's list`);
  let approve: DecodedApprove | null = null;
  if (steps.length === 2) {
    const first = steps[0];
    if (first.kind !== "approve" || !isAddressEqual(first.tx.to, USDC)) unexpected("the first transaction is not a USDC approval");
    const a = decodeFunctionData({ abi: erc20Abi, data: first.tx.data });
    if (a.functionName !== "approve") unexpected(a.functionName);
    const [spender, amount] = a.args;
    if (!isAddressEqual(spender, platform.guardedSwap)) unexpected(`approval to ${spender}`);
    if (amount !== amountIn) unexpected(`approval of ${amount}, swap of ${amountIn}`);
    approve = { kind: "approve", spender: getAddress(spender), amount };
  }
  return {
    approve,
    swap: { kind: "swap", to: getAddress(last.tx.to), poolId, poolName: poolName(listed.index), amountIn, minOut, deadline: Number(deadline), recipient: plan.account },
    signatures: steps.length,
  };
}

/** ETH the swap paid, from GuardedSwap's own Swapped event in the receipt. */
export function receivedOf(platform: Platform, receipt: TransactionReceipt): bigint | null {
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, platform.guardedSwap)) continue;
    try {
      const ev = decodeEventLog({ abi: guardedSwapAbi, eventName: "Swapped", data: log.data, topics: log.topics });
      return ev.args.amountOut;
    } catch {
      // another event
    }
  }
  return null;
}
