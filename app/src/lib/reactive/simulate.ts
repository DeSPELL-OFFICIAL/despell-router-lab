import { decodeErrorResult, decodeEventLog, encodeFunctionData, isAddressEqual, type Address, type Hex, type Log, type PublicClient } from "viem";
import { errorsAbi, erc20Abi, guardAbi, hookAbi, multicall3Abi } from "./abi";
import { sameId } from "./board";
import { fmtEth, fmtUsdc } from "@/lib/swap/format";
import { MULTICALL3, USDC, type Platform } from "./platform";
import { leastBack, type Facts, type Plan, type Step } from "./plan";
import { poolVerdict, type DecodedRevert } from "./revert";

/*
  Runs the plan's remaining transactions on the latest block without sending
  them (eth_simulateV1), with the wallet's ETH and USDC read before and after
  in the same simulation. Passes only when every transaction succeeds and what
  moves is what the card says. Gas is left out of the balances; the card adds
  it on its own line.
*/

export type Passed = { ok: true; planId: Hex; block: bigint; ethDelta: bigint; usdcDelta: bigint; gas: readonly bigint[]; gasPrice: bigint };
export type Failed = {
  ok: false;
  planId: Hex;
  block: bigint | null;
  /** "revert": the contracts refuse it. "moves": it would move something else than the card says. "unread": it could not be simulated. */
  kind: "revert" | "moves" | "unread";
  reason: string;
  /** The contract's own error, when it is one this page knows. */
  error: DecodedRevert | null;
};
export type Simulated = Passed | Failed;

export function decodeRevert(data: Hex | undefined): DecodedRevert | null {
  if (!data || data.length < 10) return null;
  try {
    const { errorName, args } = decodeErrorResult({ abi: errorsAbi, data });
    return { name: errorName, args: (args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

type CallResult = { status: "success" | "failure"; data: Hex; gasUsed: bigint; logs?: readonly Log[]; error?: Error };

/** What the simulation must show for this plan, or why it does not. Pure. */
export function wrongMoves(platform: Platform, plan: Plan, moved: { eth: bigint; usdc: bigint; logs: readonly Log[] }): string | null {
  const { facts, account } = plan;
  const { eth, usdc, logs } = moved;
  const no = (what: string) => `the simulation ${what}`;
  const exactly = (wantEth: bigint, wantUsdc: bigint) => {
    if (usdc !== wantUsdc) return no(`moves ${fmtUsdc(usdc)} USDC, the card says ${fmtUsdc(wantUsdc)}`);
    if (eth !== wantEth) return no(`moves ${fmtEth(eth)} ETH, the card says ${fmtEth(wantEth)}`);
    return null;
  };
  switch (facts.action) {
    case "swap":
      if (usdc !== -facts.amountIn) return no(`moves ${fmtUsdc(usdc)} USDC, the card says ${fmtUsdc(-facts.amountIn)}`);
      if (eth < facts.minOut) return no("receives less ETH than the minimum on the card");
      return null;
    case "open":
      return exactly(-facts.watchFee, 0n) ?? (hasEvent(logs, platform.hook, hookAbi, "PoolOpened", (a) => isAddressEqual(a.owner as Address, account)) ? null : no("opens no pool for this wallet"));
    case "fee":
      return exactly(-facts.watchFee, 0n) ?? (hasEvent(logs, platform.hook, hookAbi, "FeeUpdated", (a) => sameId(a.poolId as Hex, facts.poolId) && a.newFee === facts.fee) ? null : no("does not set this fee"));
    case "test":
      return exactly(0n, 0n) ?? (hasEvent(logs, platform.guard, guardAbi, "Reopened", (a) => sameId(a.poolId as Hex, facts.poolId) && a.tested === true) ? null : no("does not open the pool"));
    case "liquidity":
      if (usdc !== 0n) return no(`moves ${fmtUsdc(usdc)} USDC, the card says 0`);
      if (eth >= 0n || -eth > facts.amount + 1n) return no(`moves ${fmtEth(eth)} ETH, the card says at most ${fmtEth(facts.amount)}`);
      return null;
    case "withdraw": {
      const least = leastBack(facts);
      if (eth < 0n || usdc < 0n || (eth === 0n && usdc === 0n)) return no("gives nothing back");
      if (eth < least.eth || usdc < least.usdc) return no(`gives back ${fmtEth(eth)} ETH and ${fmtUsdc(usdc)} USDC, the card says at least ${fmtEth(least.eth)} ETH and ${fmtUsdc(least.usdc)} USDC`);
      return null;
    }
  }
}

function hasEvent(logs: readonly Log[], address: Address, abi: typeof hookAbi | typeof guardAbi, eventName: string, test: (args: Record<string, unknown>) => boolean): boolean {
  return logs.some((log) => {
    if (!isAddressEqual(log.address, address)) return false;
    try {
      const ev = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      return ev.eventName === eventName && test(ev.args);
    } catch {
      return false;
    }
  });
}

const STEP_NAME: Record<Facts["action"], string> = {
  swap: "the swap",
  open: "opening the pool",
  fee: "the fee change",
  liquidity: "adding liquidity",
  withdraw: "taking the liquidity out",
  test: "the test",
};

export const stepName = (plan: Plan, step: Step) => (step.kind === "approve" ? "the approval" : STEP_NAME[plan.facts.action]);

export type SimulateClient = Pick<PublicClient, "simulateBlocks" | "getGasPrice">;

/** `from`: the first transaction still to be sent. `minBlock`: simulate no earlier than this block (the last confirmation's). */
export async function simulatePlan(client: SimulateClient, platform: Platform, plan: Plan, from = 0, minBlock?: bigint): Promise<Simulated> {
  const steps = plan.steps.slice(from);
  const { account } = plan;
  const eth = { to: MULTICALL3, data: encodeFunctionData({ abi: multicall3Abi, functionName: "getEthBalance", args: [account] }) };
  const usdc = { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] }) };
  let block: bigint | null = null;
  const unread = (reason: string): Failed => ({ ok: false, planId: plan.id, block, kind: "unread", reason, error: null });
  try {
    const calls = [eth, usdc, ...steps.map((s) => ({ from: account, to: s.tx.to, data: s.tx.data, value: s.tx.value })), eth, usdc];
    const [blocks, gasPrice] = await Promise.all([client.simulateBlocks({ blocks: [{ calls: calls as never }], blockTag: "latest" }), client.getGasPrice()]);
    const results = blocks[0].calls as unknown as readonly CallResult[];
    const readAt = (i: number) => {
      const r = results[i];
      if (r?.status !== "success") throw new Error("the balances could not be read");
      return BigInt(r.data);
    };
    // The simulated block is the one after the state it runs on.
    const { number } = blocks[0];
    if (number === null) throw new Error("the node gave no block");
    block = number - 1n;
    if (minBlock !== undefined && block < minBlock) return unread("the node is behind the last confirmation");
    const ran = results.slice(2, 2 + steps.length);
    const failed = ran.findIndex((r) => r.status !== "success");
    if (failed !== -1) {
      const error = decodeRevert(ran[failed].data);
      const name = stepName(plan, steps[failed]);
      return { ok: false, planId: plan.id, block, kind: "revert", reason: `${name} would be refused${error ? ` (${error.name})` : ""}`, error };
    }
    const after = 2 + steps.length;
    const moved = { eth: readAt(after) - readAt(0), usdc: readAt(after + 1) - readAt(1), logs: ran.flatMap((r) => r.logs ?? []) };
    const wrong = wrongMoves(platform, plan, moved);
    if (wrong) return { ok: false, planId: plan.id, block, kind: "moves", reason: wrong, error: null };
    return { ok: true, planId: plan.id, block, ethDelta: moved.eth, usdcDelta: moved.usdc, gas: ran.map((r) => r.gasUsed), gasPrice };
  } catch (error) {
    return unread(`it could not be simulated: ${(error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error)).split("\n")[0]}`);
  }
}

/** Whether GuardedSwap refused the simulated swap because of the pool's mark or an unreported change. */
export const refusedByGuard = (sim: Simulated | null): boolean => sim !== null && !sim.ok && poolVerdict(sim.error) !== null;
