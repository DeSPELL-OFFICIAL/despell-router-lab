import type { Address, Hex, PublicClient } from "viem";
import { erc20Abi, guardAbi, hookAbi, multicall3Abi, payableAbi, poolManagerAbi, positionManagerAbi, quoterAbi, tankAbi, testerAbi } from "./abi";
import { outcomeOf, type TestPreview, type WatchHealth } from "./owner";
import type { OwnPosition } from "./owner-plan";
import { MULTICALL3, UNISWAP, USDC, type Platform, type PoolKey } from "./platform";
import type { Wallet } from "./swap-plan";

/*
  The smaller reads around the board: the contracts' own limits, the wallet,
  what the owner's next step needs, and whether the watch is paid for. Each is
  one eth_call, so its values are from one block.
*/

export type ReadClient = Pick<PublicClient, "multicall">;

/** The contracts' limits. They may be redeployed with others, so the page never writes one down. */
export type Params = {
  /** What opening a pool and changing a fee pay the watch, in wei. */
  watchFee: bigint;
  /** Quiet time after the newest reported change before the test may pass. */
  stableSeconds: number;
  /** The highest fee the test accepts. */
  maxFee: number;
  trialUsdc: bigint;
  maxLossBps: number;
  /** After this many seconds anyone may flag a change Reactive has not reported. */
  unreportedAfter: number;
};

async function all(client: ReadClient, contracts: readonly unknown[]): Promise<unknown[]> {
  return (await client.multicall({ multicallAddress: MULTICALL3, contracts: contracts as never, allowFailure: false, batchSize: 0 })) as unknown[];
}

export async function readParams(client: ReadClient, p: Platform): Promise<Params> {
  const [watchFee, stableSeconds, maxFee, trialUsdc, maxLossBps, unreportedAfter] = await all(client, [
    { address: p.hook, abi: hookAbi, functionName: "watchFee" },
    { address: p.guard, abi: guardAbi, functionName: "stableSeconds" },
    { address: p.tester, abi: testerAbi, functionName: "maxFee" },
    { address: p.tester, abi: testerAbi, functionName: "trialUsdc" },
    { address: p.tester, abi: testerAbi, functionName: "maxLossBps" },
    { address: p.tester, abi: testerAbi, functionName: "unreportedAfter" },
  ]);
  return {
    watchFee: watchFee as bigint,
    stableSeconds: Number(stableSeconds),
    maxFee: Number(maxFee),
    trialUsdc: trialUsdc as bigint,
    maxLossBps: Number(maxLossBps),
    unreportedAfter: Number(unreportedAfter),
  };
}

export async function readWallet(client: ReadClient, p: Platform, account: Address): Promise<Wallet> {
  const [eth, usdc, allowance] = (await all(client, [
    { address: MULTICALL3, abi: multicall3Abi, functionName: "getEthBalance", args: [account] },
    { address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [account] },
    { address: USDC, abi: erc20Abi, functionName: "allowance", args: [account, p.guardedSwap] },
  ])) as bigint[];
  return { account, eth, usdc, allowance };
}

export type OwnerRead = { preview: TestPreview; fillsTrial: boolean; /** ETH the trial amount buys, whatever the mark says; 0 when the pool cannot fill it. */ trialOut: bigint; block: bigint };

/** What the test would answer now (PoolTester.preview, run and thrown away), and whether the pool fills its trial amount. */
export async function readOwnerPool(client: ReadClient, p: Platform, pool: { id: Hex; key: PoolKey }, trialUsdc: bigint): Promise<OwnerRead> {
  const [number, preview, quote] = (await client.multicall({
    multicallAddress: MULTICALL3,
    contracts: [
      { address: MULTICALL3, abi: multicall3Abi, functionName: "getBlockNumber" },
      { address: p.tester, abi: testerAbi, functionName: "preview", args: [pool.id] },
      { address: UNISWAP.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{ poolKey: pool.key, zeroForOne: false, exactAmount: trialUsdc, hookData: "0x" }] },
    ] as never,
    allowFailure: true,
    batchSize: 0,
  })) as readonly ({ status: "success"; result: unknown } | { status: "failure"; error: Error })[];
  if (preview.status !== "success" || number.status !== "success") throw new Error("the test could not be read");
  const trialOut = quote.status === "success" ? (quote.result as readonly [bigint, bigint])[0] : 0n;
  const r = preview.result as { outcome: number; retryAt: bigint; lossBps: bigint };
  return {
    preview: { outcome: outcomeOf(r.outcome), retryAt: r.retryAt > 0n ? Number(r.retryAt) : null, lossBps: Number(r.lossBps) },
    // A pool that cannot fill the amount makes the quote revert; that is an answer.
    fillsTrial: trialOut > 0n,
    trialOut,
    block: number.result as bigint,
  };
}

export const LASNA_PAYMENTS: Address = "0x8888888888888888888888888888888888888888";

export type LasnaClient = Pick<PublicClient, "getBalance" | "readContract">;

/** The watch's money on both chains. Lasna's part is null when Lasna does not answer; Base Sepolia's part must. */
export async function readWatch(client: ReadClient, lasna: LasnaClient, p: Platform): Promise<WatchHealth> {
  const [[health], funds, debt] = await Promise.all([
    all(client, [{ address: p.tank, abi: tankAbi, functionName: "health" }]),
    lasna.getBalance({ address: p.reflex }).catch(() => null),
    lasna.readContract({ address: LASNA_PAYMENTS, abi: payableAbi, functionName: "debt", args: [p.reflex] }).catch(() => null),
  ]);
  const [, guardBalance, guardReserves, guardDebt] = health as readonly [bigint, bigint, bigint, bigint];
  return { guardDebt, guardFunds: guardBalance + guardReserves, reflexDebt: debt, reflexFunds: funds };
}


/** A position's token id and the range it was made for, which never changes. */
export type PositionRange = { id: bigint; tickLower: number; tickUpper: number };

/** Positions ever added to the pool through the PositionManager, from the PoolManager's logs. */
export async function readPositionRanges(logs: Pick<PublicClient, "getLogs" | "getBlockNumber">, poolId: Hex, fromBlock: bigint, window: bigint): Promise<PositionRange[]> {
  const head = await logs.getBlockNumber();
  const found = new Map<bigint, PositionRange>();
  for (let start = fromBlock; start <= head; start += window) {
    const end = start + window - 1n > head ? head : start + window - 1n;
    const logsFound = await logs.getLogs({ address: UNISWAP.poolManager, event: poolManagerAbi[0], args: { id: poolId, sender: UNISWAP.positionManager }, fromBlock: start, toBlock: end });
    for (const log of logsFound) {
      const { salt, tickLower, tickUpper } = log.args;
      if (salt && tickLower !== undefined && tickUpper !== undefined) found.set(BigInt(salt), { id: BigInt(salt), tickLower, tickUpper });
    }
  }
  return [...found.values()];
}

/** Those the account owns and that still hold liquidity, with what is in them. A position that cannot be read is left out: it was burned. */
export async function readOwnPositions(client: ReadClient, account: Address, ranges: readonly PositionRange[]): Promise<OwnPosition[]> {
  if (ranges.length === 0) return [];
  const answers = (await client.multicall({
    multicallAddress: MULTICALL3,
    contracts: ranges.flatMap(({ id }) => [
      { address: UNISWAP.positionManager, abi: positionManagerAbi, functionName: "ownerOf", args: [id] },
      { address: UNISWAP.positionManager, abi: positionManagerAbi, functionName: "getPositionLiquidity", args: [id] },
    ]) as never,
    allowFailure: true,
    batchSize: 0,
  })) as readonly { status: string; result?: unknown }[];
  return ranges.flatMap((range, i) => {
    const owner = answers[i * 2];
    const liquidity = answers[i * 2 + 1];
    const held = owner.status === "success" && (owner.result as string).toLowerCase() === account.toLowerCase() && liquidity.status === "success" ? (liquidity.result as bigint) : 0n;
    return held > 0n ? [{ ...range, liquidity: held }] : [];
  });
}
