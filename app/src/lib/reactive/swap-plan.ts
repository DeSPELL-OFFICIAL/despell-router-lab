import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import type { Quote as LabQuote, Step, SwapPlan } from "@/lib/swap/plan";
import { erc20Abi, guardedSwapAbi } from "./abi";
import { findPool, poolName, type Board, type Quote } from "./board";
import { BASE_SEPOLIA_ID, DYNAMIC_FEE, ETH, poolIdOf, USDC, type Platform } from "./platform";

/*
  The trader's transactions: at most one USDC approval, for exactly this
  swap's amount, to GuardedSwap; then GuardedSwap.swapExactIn. GuardedSwap
  pays only its caller and takes USDC only from its caller, so the signer is
  the recipient by construction; the card still decodes and states it.

  The plan has the shape the lab's signing loop takes (lib/swap/sign-loop),
  so the same loop signs it: simulate again before each transaction, stop on
  a failed check, keep "sent but not confirmed" apart from "reverted".

  The card reads every value it shows back from the bytes (decodeSwapPlan).
  Anything else than these exact shapes throws instead of being shown.
*/

export const SLIPPAGE_BPS = 50;
export const DEADLINE_SECONDS = 10 * 60;

export type Wallet = { account: Address; usdc: bigint; eth: bigint; allowance: bigint };

export const minOutFor = (expectedOut: bigint, slippageBps = SLIPPAGE_BPS) => (expectedOut * BigInt(10_000 - slippageBps)) / 10_000n;

export function buildSwapPlan(platform: Platform, quote: Quote, wallet: Wallet, nowSec: number): SwapPlan {
  const account = getAddress(wallet.account);
  if (quote.amountIn <= 0n || quote.expectedOut <= 0n) throw new Error("Empty quote");
  const minOut = minOutFor(quote.expectedOut);
  if (minOut <= 0n) throw new Error("Minimum received rounds to zero");
  const deadline = nowSec + DEADLINE_SECONDS;
  const steps: Step[] = [];
  if (wallet.allowance < quote.amountIn) {
    steps.push({ kind: "approve", tx: { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [platform.guardedSwap, quote.amountIn] }), value: 0n } });
  }
  steps.push({
    kind: "swap",
    tx: {
      to: platform.guardedSwap,
      data: encodeFunctionData({ abi: guardedSwapAbi, functionName: "swapExactIn", args: [quote.pool.key, false, quote.amountIn, minOut, BigInt(deadline)] }),
      value: 0n,
    },
  });
  const id = keccak256(stringToHex(JSON.stringify([BASE_SEPOLIA_ID, account, steps.map((s) => [s.kind, s.tx.to, s.tx.data])])));
  const labQuote: LabQuote = { chainId: BASE_SEPOLIA_ID, amountIn: quote.amountIn, expectedOut: quote.expectedOut, block: quote.block, at: nowSec * 1000, lpFee: quote.pool.lpFee, pool: quote.pool.id };
  return { id, chainId: BASE_SEPOLIA_ID, account, amountIn: quote.amountIn, expectedOut: quote.expectedOut, minOut, slippageBps: SLIPPAGE_BPS, deadline, quote: labQuote, steps };
}

export type DecodedApprove = { kind: "approve"; spender: Address; amount: bigint };
export type DecodedSwap = {
  kind: "swap";
  to: Address;
  poolId: Hex;
  /** "Pool A", from the board; null when the board does not list it (then the plan is not signed). */
  poolName: string | null;
  amountIn: bigint;
  minOut: bigint;
  deadline: number;
  /** Who receives the ETH: GuardedSwap pays its caller, the signer. */
  recipient: Address;
};
export type DecodedSwapPlan = { approve: DecodedApprove | null; swap: DecodedSwap; signatures: number };

function fail(message: string): never {
  throw new Error(`Unexpected transaction: ${message}`);
}

/**
 * Reads the plan back from its bytes and checks every value the card states: the contracts, the approval's spender
 * and amount, the pool key (our hook, ETH and USDC, the dynamic-fee flag, a pool the board lists), the direction, the
 * minimum and the deadline. `board`: the pools as last read; a pool it does not list is refused.
 */
export function decodeSwapPlan(platform: Platform, plan: SwapPlan, board: Board | null): DecodedSwapPlan {
  const { steps } = plan;
  if (steps.length < 1 || steps.length > 2) fail(`${steps.length} transactions`);
  for (const s of steps) if (s.tx.value !== 0n) fail(`sends ${s.tx.value} wei of ETH`);
  const last = steps[steps.length - 1];
  if (last.kind !== "swap" || !isAddressEqual(last.tx.to, platform.guardedSwap)) fail("the last transaction is not GuardedSwap");
  const call = decodeFunctionData({ abi: guardedSwapAbi, data: last.tx.data });
  if (call.functionName !== "swapExactIn") fail(call.functionName);
  const [key, zeroForOne, amountIn, minOut, deadline] = call.args;
  if (!isAddressEqual(key.hooks, platform.hook)) fail(`pool hook ${key.hooks}`);
  if (!isAddressEqual(key.currency0, ETH) || !isAddressEqual(key.currency1, USDC)) fail("pool currencies");
  if (key.fee !== DYNAMIC_FEE) fail(`pool fee flag ${key.fee}`);
  if (zeroForOne) fail("direction ETH -> USDC");
  if (amountIn !== plan.amountIn) fail(`amount ${amountIn}, the plan says ${plan.amountIn}`);
  if (minOut !== plan.minOut || minOut <= 0n) fail(`minimum ${minOut}`);
  if (Number(deadline) !== plan.deadline) fail("deadline");
  const poolId = poolIdOf(key);
  if (plan.quote.pool && poolId.toLowerCase() !== plan.quote.pool.toLowerCase()) fail("pool differs from the quote");
  const listed = findPool(board, poolId);
  if (board && !listed) fail(`pool ${poolId.slice(0, 10)}… is not on the watched hook's list`);
  let approve: DecodedApprove | null = null;
  if (steps.length === 2) {
    const first = steps[0];
    if (first.kind !== "approve" || !isAddressEqual(first.tx.to, USDC)) fail("the first transaction is not a USDC approval");
    const a = decodeFunctionData({ abi: erc20Abi, data: first.tx.data });
    if (a.functionName !== "approve") fail(a.functionName);
    const [spender, amount] = a.args;
    if (!isAddressEqual(spender, platform.guardedSwap)) fail(`approval to ${spender}`);
    if (amount !== amountIn) fail(`approval of ${amount}, swap of ${amountIn}`);
    approve = { kind: "approve", spender: getAddress(spender), amount };
  }
  return {
    approve,
    swap: { kind: "swap", to: getAddress(last.tx.to), poolId, poolName: listed ? poolName(listed.index) : null, amountIn, minOut, deadline: Number(deadline), recipient: plan.account },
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
