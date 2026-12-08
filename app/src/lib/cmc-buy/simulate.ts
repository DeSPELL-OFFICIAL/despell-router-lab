import { decodeEventLog, erc20Abi, isAddressEqual, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { simulateCalls } from "viem/actions";
import type { BuyPlan } from "./plan";

/*
  The buy card's safety check. LI.FI's swap call data cannot be read back
  into amounts the way the Uniswap cards decode theirs, so the card judges
  what the transactions do instead: it runs the plan's remaining
  transactions from the buyer's address on the latest block (eth_simulateV1,
  viem's asset-change tracing) and passes only when

    - every transaction succeeds,
    - exactly the plan's USDC amount leaves the wallet,
    - at least the plan's minimum of the wrapper arrives,
    - no other token, and no native coin, leaves the wallet.

  It runs before the sign button turns on and again before every
  transaction (sign-loop.ts).

  What it does not see:
    - It judges the block it ran on. The minimum the card shows is LI.FI's
      toAmountMin; the card does not decode the swap call data, so that
      number is not checked against the minimum and receiver inside it. If
      LI.FI's answer were wrong, a price move between the simulation and
      inclusion could deliver less than the card showed.
    - "No other token leaves" rests on viem's asset-change tracing, which
      measures the balances of the tokens that emit a Transfer from the
      buyer in the simulation's logs, and of the called contracts. A token
      that moves without a standard Transfer log (an ERC-1155 among them)
      is not seen. The only contract called is LI.FI's Diamond with no
      native value, so that needs an approval the buyer gave the Diamond
      earlier.
*/

const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export type BuySimulation =
  | { ok: true; planId: Hex; block: bigint; usdcDelta: bigint; tokenDelta: bigint; gas: bigint; gasPrice: bigint }
  | { ok: false; planId: Hex; block: bigint | null; reason: string };

export type AssetChange = { token: { address: Address; symbol?: string }; value: { diff: bigint } };
export type CallResult = { status: "success" | "failure"; gasUsed: bigint };

const STEP_NAME = { approve: "approval", swap: "swap" } as const;

/** The judgment alone, on a simulation's results: null when it passes, else why not. */
export function judgeBuySimulation(plan: BuyPlan, from: number, results: readonly CallResult[], changes: readonly AssetChange[]): string | null {
  const steps = plan.steps.slice(from);
  if (results.length !== steps.length) return "The simulation did not run every transaction";
  const failed = results.findIndex((r) => r.status !== "success");
  if (failed !== -1) return `Step ${from + failed + 1} of ${plan.steps.length} (${STEP_NAME[steps[failed].kind]}) would revert`;

  let usdcDelta = BigInt(0);
  let tokenDelta = BigInt(0);
  for (const c of changes) {
    const addr = c.token.address;
    if (isAddressEqual(addr, plan.usdc)) usdcDelta = c.value.diff;
    else if (isAddressEqual(addr, plan.token.address)) tokenDelta = c.value.diff;
    else if (c.value.diff < BigInt(0)) {
      const what = isAddressEqual(addr, NATIVE) ? "native coin" : `${c.token.symbol ?? "a token"} (${addr})`;
      return `The simulation also sends ${what} out of your wallet`;
    }
  }
  if (usdcDelta !== -plan.amountIn) return `The simulation moves ${-usdcDelta} USDC units out of your wallet, the card says ${plan.amountIn}`;
  if (tokenDelta < plan.minOut) return `The simulation receives less ${plan.token.symbol} than the minimum on the card`;
  return null;
}

/**
 * Simulates the plan's transactions from `from` on, in order, from the buyer's address.
 * `minBlock`: no earlier than this block (the block of the approval just confirmed), since a
 * load-balanced RPC node may still be a block behind.
 */
export async function simulateBuy(client: PublicClient, plan: BuyPlan, from = 0, minBlock?: bigint): Promise<BuySimulation> {
  const steps = plan.steps.slice(from);
  let block: bigint | null = null;
  try {
    const latest = await client.getBlockNumber({ cacheTime: 0 });
    block = minBlock !== undefined && minBlock > latest ? minBlock : latest;
    const [sim, gasPrice] = await Promise.all([
      simulateCalls(client, {
        account: plan.account,
        blockNumber: block,
        calls: steps.map((s) => ({ to: s.tx.to, data: s.tx.data, value: s.tx.value })),
        traceAssetChanges: true,
      }),
      client.getGasPrice(),
    ]);
    const why = judgeBuySimulation(plan, from, sim.results, sim.assetChanges);
    if (why) return { ok: false, planId: plan.id, block, reason: why };
    const usdc = sim.assetChanges.find((c) => isAddressEqual(c.token.address, plan.usdc));
    const token = sim.assetChanges.find((c) => isAddressEqual(c.token.address, plan.token.address));
    const gas = sim.results.reduce((sum, r) => sum + r.gasUsed, BigInt(0));
    return { ok: true, planId: plan.id, block, usdcDelta: usdc?.value.diff ?? BigInt(0), tokenDelta: token?.value.diff ?? BigInt(0), gas, gasPrice };
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { ok: false, planId: plan.id, block, reason: `Simulation could not run: ${message}` };
  }
}

/** The wrapper the swap delivered to the buyer, summed from the swap receipt's Transfer logs; null if none is found. */
export function receivedFromReceipt(plan: BuyPlan, receipt: TransactionReceipt): bigint | null {
  let total = BigInt(0);
  let seen = false;
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, plan.token.address)) continue;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, eventName: "Transfer", data: log.data, topics: log.topics });
      if (isAddressEqual(ev.args.to, plan.account)) {
        total += ev.args.value;
        seen = true;
      }
    } catch {
      // Not a Transfer.
    }
  }
  return seen ? total : null;
}
