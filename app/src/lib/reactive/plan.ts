import { keccak256, stringToHex, type Address, type Hex } from "viem";
import type { Tx } from "@/lib/swap/plan";
import { BASE_SEPOLIA_ID, type PoolKey } from "./platform";

/*
  One thing the visitor is asked to sign: its transactions, in order, and
  what they are meant to do. The last transaction does it; the ones before
  are what it needs (a USDC approval). `facts` are the numbers the plan was
  built from. The card shows them only after decoding the bytes and finding
  the same (swap-plan.ts, owner-plan.ts).
*/

export type Step = { kind: "approve" | "act"; tx: Tx };

export type SwapFacts = { action: "swap"; poolId: Hex; key: PoolKey; amountIn: bigint; minOut: bigint; expectedOut: bigint; lpFee: number; block: bigint };
export type OpenFacts = { action: "open"; sqrtPriceX96: bigint; fee: number; watchFee: bigint };
export type FeeFacts = { action: "fee"; poolId: Hex; oldFee: number; fee: number; watchFee: bigint };
export type LiquidityFacts = { action: "liquidity"; poolId: Hex; key: PoolKey; amount: bigint; tickLower: number; tickUpper: number; liquidity: bigint };
/** ETH and USDC, in base units. */
export type AmountPair = { eth: bigint; usdc: bigint };
/** `mins[i]` is the least position `tokenIds[i]` may give back, fees not counted. */
export type WithdrawFacts = { action: "withdraw"; poolId: Hex; tokenIds: readonly bigint[]; mins: readonly AmountPair[] };
/** What taking the positions out gives back at the least, all of them together. */
export const leastBack = (facts: Pick<WithdrawFacts, "mins">): AmountPair => facts.mins.reduce((sum, m) => ({ eth: sum.eth + m.eth, usdc: sum.usdc + m.usdc }), { eth: 0n, usdc: 0n });
export type TestFacts = { action: "test"; poolId: Hex };
export type Facts = SwapFacts | OpenFacts | FeeFacts | LiquidityFacts | WithdrawFacts | TestFacts;
export type Action = Facts["action"];

export type Plan<F extends Facts = Facts> = {
  id: Hex;
  account: Address;
  /** Unix seconds. On chain where the call takes a deadline; for the others the page stops offering the plan then. */
  deadline: number;
  steps: readonly Step[];
  facts: F;
};

export const DEADLINE_SECONDS = 10 * 60;

export function makePlan<F extends Facts>(account: Address, deadline: number, steps: readonly Step[], facts: F): Plan<F> {
  const id = keccak256(stringToHex(JSON.stringify([BASE_SEPOLIA_ID, account, facts.action, steps.map((s) => [s.kind, s.tx.to, s.tx.data, s.tx.value.toString()])])));
  return { id, account, deadline, steps, facts };
}

export function unexpected(message: string): never {
  throw new Error(`Unexpected transaction: ${message}`);
}
