import {
  BaseError,
  ContractFunctionRevertedError,
  decodeEventLog,
  encodeFunctionData,
  isAddressEqual,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { simulateCalls } from "viem/actions";
import { erc20Abi, mockMintAbi, permit2Abi, quoterV2Abi, stateViewAbi, swapRouter02Abi, v4PoolManagerSwapEvent, v4QuoterAbi, wethWithdrawalEvent } from "./abi";
import { nativeCoin, tokenIn, wrappedNative, X_LAYER_ID, type BaseSepoliaSwap, type SwapChain, type V4Pool } from "./chains";
import { fmtUnits } from "./format";
import { ROUTER_KEEPS_OUTPUT, type Quote, type Step, type SwapPlan, type WalletState } from "./plan";
import { onSimulationRpcs } from "./simulation-rpcs";

/*
  Everything the card reads from a chain. Reads only: nothing here signs or
  sends. Everything runs on the chain's public RPC, except X Layer's
  simulations, which run on the RPCs that serve eth_simulateV1
  (simulation-rpcs.ts). X Layer quotes stay on X Layer's own RPC.
*/

/** Address that only ever appears in read-only simulations (no key exists for it). */
const PROBE: Address = "0x00000000000000000000000000000000DE5BE11a";

/** No listed pool is left to quote, or none of those left can fill the amount. */
export class NoRouteError extends Error {
  override name = "NoRouteError";
}

/** The quoter reverted for this pool (not initialized, not enough liquidity), as opposed to an RPC failure. */
function reverted(error: unknown): boolean {
  return error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError) !== null;
}

async function quotePool(client: PublicClient, chain: BaseSepoliaSwap, pool: V4Pool, amountIn: bigint, block: bigint) {
  const [{ result }, slot0] = await Promise.all([
    client.simulateContract({
      address: chain.quoter,
      abi: v4QuoterAbi,
      functionName: "quoteExactInputSingle",
      args: [{ poolKey: pool.key, zeroForOne: false, exactAmount: amountIn, hookData: "0x" }],
      blockNumber: block,
    }),
    client.readContract({ address: chain.stateView, abi: stateViewAbi, functionName: "getSlot0", args: [pool.id], blockNumber: block }),
  ]);
  return { pool, expectedOut: result[0], lpFee: slot0[3] };
}

/**
 * A quote for `amountIn` of the chain's token in -> its native coin. On X Layer it is QuoterV2's answer for the one
 * listed pool at one block. On Base Sepolia it quotes every listed pool not in `leaveOut` at one block and
 * keeps the one that pays the most; a pool the quoter cannot use (not initialized, too little liquidity) drops out,
 * and when none is left it throws NoRouteError. An RPC failure on any pool fails the whole quote rather than quietly
 * picking another pool.
 */
export async function readQuote(client: PublicClient, chain: SwapChain, amountIn: bigint, leaveOut: readonly Hex[] = []): Promise<Quote> {
  const block = await client.getBlockNumber({ cacheTime: 0 });
  if (chain.dex === "uniswap-v4") {
    const out = new Set(leaveOut.map((id) => id.toLowerCase()));
    const candidates = chain.pools.filter((p) => !out.has(p.id.toLowerCase()));
    if (candidates.length === 0) throw new NoRouteError("every listed pool is left out");
    const tried = await Promise.all(
      candidates.map((pool) =>
        quotePool(client, chain, pool, amountIn, block).catch((error: unknown) => {
          if (!reverted(error)) throw error;
          return { pool, expectedOut: 0n, lpFee: 0 };
        }),
      ),
    );
    const usable = tried.filter((q) => q.expectedOut > 0n);
    if (usable.length === 0) throw new NoRouteError(`no pool left can fill ${amountIn} USDC units (${candidates.map((p) => p.label).join(", ")})`);
    const best = usable.reduce((a, b) => (b.expectedOut > a.expectedOut ? b : a));
    return { chainId: chain.id, amountIn, expectedOut: best.expectedOut, block, at: Date.now(), lpFee: best.lpFee, pool: best.pool.id };
  }
  if (chain.id === X_LAYER_ID) {
    const t = chain.tokenIn;
    if (amountIn > chain.maxAmountIn) throw new Error(`${fmtUnits(amountIn, t.decimals, 6)} ${t.symbol} is above the ${chain.name} limit of ${fmtUnits(chain.maxAmountIn, t.decimals, 6)} ${t.symbol}`);
    // QuoterV2 runs the swap through Factory.getPool(tokenIn, wrapped, fee), the listed pool, and reports what it pays.
    const { result } = await client.simulateContract({
      address: chain.quoterV2,
      abi: quoterV2Abi,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn: chain.tokenIn.address, tokenOut: chain.wrapped, amountIn, fee: chain.pool.fee, sqrtPriceLimitX96: 0n }],
      blockNumber: block,
    });
    return { chainId: chain.id, amountIn, expectedOut: result[0], block, at: Date.now(), lpFee: chain.pool.fee };
  }
  // No Uniswap quoter on GIWA Sepolia points at this factory, so the quote is the swap itself, simulated:
  // a probe address mints the mock USDC (anyone can), approves the router and swaps. Nothing is sent.
  const sim = await simulateCalls(client, {
    account: PROBE,
    blockNumber: block,
    calls: [
      { to: chain.usdc.address, data: encodeFunctionData({ abi: mockMintAbi, functionName: "mint", args: [PROBE, amountIn] }) },
      { to: chain.usdc.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [chain.swapRouter02, amountIn] }) },
      {
        to: chain.swapRouter02,
        data: encodeFunctionData({
          abi: swapRouter02Abi,
          functionName: "exactInputSingle",
          args: [{ tokenIn: chain.usdc.address, tokenOut: chain.weth, fee: chain.pool.fee, recipient: ROUTER_KEEPS_OUTPUT, amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
        }),
      },
    ],
  });
  const swap = sim.results[2];
  if (!swap || swap.status !== "success") throw new Error("GIWA quote simulation reverted");
  const [expectedOut] = decodeUint256(swap.data);
  return { chainId: chain.id, amountIn, expectedOut, block, at: Date.now(), lpFee: chain.pool.fee };
}

function decodeUint256(data: `0x${string}`): [bigint] {
  if (data.length < 66) throw new Error("Short return data");
  return [BigInt(data.slice(0, 66))];
}

export async function readWallet(client: PublicClient, chain: SwapChain, account: Address): Promise<WalletState & { ethBalance: bigint }> {
  const spender = chain.dex === "uniswap-v4" ? chain.permit2 : chain.swapRouter02;
  const token = tokenIn(chain).address;
  const [usdcBalance, erc20Allowance, ethBalance, permit2] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account, spender] }),
    client.getBalance({ address: account }),
    chain.dex === "uniswap-v4"
      ? client.readContract({ address: chain.permit2, abi: permit2Abi, functionName: "allowance", args: [account, chain.usdc.address, chain.universalRouter] })
      : Promise.resolve(undefined),
  ]);
  return {
    account,
    usdcBalance,
    erc20Allowance,
    ethBalance,
    permit2: permit2 ? { amount: permit2[0], expiration: permit2[1] } : undefined,
  };
}

const STEP_NAME: Record<Step["kind"], string> = { approve: "approve", "permit2-approve": "Permit2 allowance", swap: "swap" };

export type Simulation =
  | {
      ok: true;
      planId: `0x${string}`;
      block: bigint;
      /** Native coin (ETH, OKB) the account ends with minus what it started with (gas is not charged in a simulation). */
      ethDelta: bigint;
      usdcDelta: bigint;
      gas: bigint;
      gasPrice: bigint;
    }
  | { ok: false; planId: `0x${string}`; block: bigint | null; reason: string };

/**
 * Runs the plan's remaining transactions, in order, from the signer's address on the latest block
 * (eth_simulateV1). Passes only when every call succeeds, exactly the swap amount of USDC leaves,
 * and at least the signed minimum of ETH arrives.
 *
 * `minBlock`: simulate no earlier than this block (the block of the approval just confirmed). Public
 * RPCs sit behind load balancers, and a node a block behind would not see that approval yet.
 *
 * `rpcs`: one client, or the simulation RPCs to try in order (simulation-rpcs.ts). Each runs the whole
 * simulation on its own; it only fails to run when every one of them failed. A rate-limited RPC is asked again
 * after short waits, on every chain, so a single client also gets those waits (1.4 s at most).
 */
export async function simulatePlan(rpcs: PublicClient | readonly PublicClient[], chain: SwapChain, plan: SwapPlan, from = 0, minBlock?: bigint): Promise<Simulation> {
  const steps: readonly Step[] = plan.steps.slice(from);
  let block: bigint | null = null;
  try {
    return await onSimulationRpcs((Array.isArray(rpcs) ? rpcs : [rpcs]) as readonly PublicClient[], async (client): Promise<Simulation> => {
      const latest = await client.getBlockNumber({ cacheTime: 0 });
      const at = minBlock !== undefined && minBlock > latest ? minBlock : latest;
      block = at;
      const [sim, gasPrice] = await Promise.all([
        simulateCalls(client, {
          account: plan.account,
          blockNumber: at,
          calls: steps.map((s) => ({ to: s.tx.to, data: s.tx.data, value: s.tx.value })),
          traceAssetChanges: true,
        }),
        client.getGasPrice(),
      ]);
      const failed = sim.results.findIndex((r) => r.status !== "success");
      if (failed !== -1) {
        const step = steps[failed];
        return { ok: false, planId: plan.id, block: at, reason: `Step ${from + failed + 1} of ${plan.steps.length} (${STEP_NAME[step.kind]}) would revert` };
      }
      // viem reports the native coin's change under this address on every chain.
      const eth = sim.assetChanges.find((c) => isAddressEqual(c.token.address, "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"));
      const token = tokenIn(chain);
      const usdc = sim.assetChanges.find((c) => isAddressEqual(c.token.address, token.address));
      const ethDelta = eth?.value.diff ?? 0n;
      const usdcDelta = usdc?.value.diff ?? 0n;
      if (usdcDelta !== -plan.amountIn) {
        return { ok: false, planId: plan.id, block: at, reason: `Simulation moved ${usdcDelta} ${token.symbol} units, the card says ${-plan.amountIn}` };
      }
      if (ethDelta < plan.minOut) {
        return { ok: false, planId: plan.id, block: at, reason: `Simulation receives less ${nativeCoin(chain).symbol} than the minimum on the card` };
      }
      const gas = sim.results.reduce((sum, r) => sum + r.gasUsed, 0n);
      return { ok: true, planId: plan.id, block: at, ethDelta, usdcDelta, gas, gasPrice };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { ok: false, planId: plan.id, block, reason: `Simulation could not run: ${message}` };
  }
}

/** Native coin (ETH, OKB) the swap paid out, read from the swap transaction's own logs. */
export function receivedFromReceipt(chain: SwapChain, receipt: TransactionReceipt): bigint | null {
  for (const log of receipt.logs) {
    try {
      if (chain.dex === "uniswap-v4") {
        const ev = decodeEventLog({ abi: v4PoolManagerSwapEvent, data: log.data, topics: log.topics });
        // amount0 is the ETH side of the swap; the PoolManager emits the swapper's delta (positive = paid out).
        if (chain.pools.some((p) => p.id === ev.args.id)) return ev.args.amount0 < 0n ? -ev.args.amount0 : ev.args.amount0;
      } else if (isAddressEqual(log.address, wrappedNative(chain))) {
        // unwrapWETH9 turns the router's WETH (WOKB) into the ETH (OKB) it sends on, in one Withdrawal.
        const ev = decodeEventLog({ abi: wethWithdrawalEvent, data: log.data, topics: log.topics });
        if (isAddressEqual(ev.args.src, chain.swapRouter02)) return ev.args.wad;
      }
    } catch {
      // Not the event we look for.
    }
  }
  return null;
}
