import { concatHex, decodeAbiParameters, decodeEventLog, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, isAddressEqual, numberToHex, parseAbiParameters, type Address, type Hex, type TransactionReceipt } from "viem";
import { hookAbi, positionManagerAbi, testerAbi } from "./abi";
import { sameId, type Pool } from "./board";
import { DEADLINE_SECONDS, makePlan, unexpected, type Facts, type FeeFacts, type LiquidityFacts, type OpenFacts, type AmountPair, type Plan, type TestFacts, type WithdrawFacts } from "./plan";
import { DYNAMIC_FEE, ETH, poolIdOf, UNISWAP, USDC, type Platform } from "./platform";
import { amountsForLiquidity, ethOnlyRange, liquidityForAmount0, sqrtPriceAtTick } from "./ticks";

/*
  What a pool owner signs: open a pool, add ETH, change the fee, run the
  test, take the liquidity back. One transaction each.

  Opening a pool and changing its fee send exactly the hook's watch fee, read
  from the hook. Liquidity goes through Uniswap's PositionManager, and the
  position belongs to the signer.

  As with the swap, the card's values are read back from the bytes
  (decodeOwnerPlan); anything else throws.
*/

/**
 * The ETH the liquidity step adds: enough for the test's trial trade (about twice its size at the seeded price). One
 * constant, so a change of the trial amount is one change here.
 */
export const LIQUIDITY_ETH = 1_000_000_000_000_000n;

/** v4-periphery Actions.sol */
const ACTION = { burn: 0x03, mint: 0x02, settlePair: 0x0d, takePair: 0x11, sweep: 0x14 } as const;

const UNLOCK = parseAbiParameters("bytes actions, bytes[] params");
const MINT = parseAbiParameters("(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, int24 tickLower, int24 tickUpper, uint256 liquidity, uint128 amount0Max, uint128 amount1Max, address owner, bytes hookData");
const BURN = parseAbiParameters("uint256 tokenId, uint128 amount0Min, uint128 amount1Min, bytes hookData");
const PAIR = parseAbiParameters("address currency0, address currency1");
const TAKE_PAIR = parseAbiParameters("address currency0, address currency1, address recipient");
const SWEEP = parseAbiParameters("address currency, address to");

const actionsHex = (codes: readonly number[]) => concatHex(codes.map((c) => numberToHex(c, { size: 1 })));
const unlock = (codes: readonly number[], params: readonly Hex[]) => encodeAbiParameters(UNLOCK, [actionsHex(codes), [...params]]);

export function buildOpenPlan(platform: Platform, account: Address, at: { sqrtPriceX96: bigint; fee: number; watchFee: bigint }, nowSec: number): Plan<OpenFacts> {
  const data = encodeFunctionData({ abi: hookAbi, functionName: "openPool", args: [at.sqrtPriceX96, at.fee] });
  return makePlan(getAddress(account), nowSec + DEADLINE_SECONDS, [{ kind: "act", tx: { to: platform.hook, data, value: at.watchFee } }], { action: "open", ...at });
}

export function buildFeePlan(platform: Platform, account: Address, pool: Pool, fee: number, watchFee: bigint, nowSec: number): Plan<FeeFacts> {
  if (fee === pool.lpFee) throw new Error("The pool already has this fee");
  const data = encodeFunctionData({ abi: hookAbi, functionName: "setFee", args: [pool.id, fee] });
  return makePlan(getAddress(account), nowSec + DEADLINE_SECONDS, [{ kind: "act", tx: { to: platform.hook, data, value: watchFee } }], { action: "fee", poolId: pool.id, oldFee: pool.lpFee, fee, watchFee });
}

export function buildTestPlan(platform: Platform, account: Address, poolId: Hex, nowSec: number): Plan<TestFacts> {
  const data = encodeFunctionData({ abi: testerAbi, functionName: "reopen", args: [poolId] });
  return makePlan(getAddress(account), nowSec + DEADLINE_SECONDS, [{ kind: "act", tx: { to: platform.tester, data, value: 0n } }], { action: "test", poolId });
}

/** ETH-only liquidity just above the pool's price. The PoolManager rounds what is owed up, so one wei more may be sent; what is not used is swept back. */
export function buildLiquidityPlan(account: Address, pool: Pool, amount: bigint, nowSec: number): Plan<LiquidityFacts> {
  const owner = getAddress(account);
  const deadline = nowSec + DEADLINE_SECONDS;
  const { tickLower, tickUpper } = ethOnlyRange(pool.tick, pool.key.tickSpacing);
  const liquidity = liquidityForAmount0(sqrtPriceAtTick(tickLower), sqrtPriceAtTick(tickUpper), amount);
  if (liquidity <= 0n) throw new Error("This amount is too small to add");
  const max = amount + 1n;
  const unlockData = unlock(
    [ACTION.mint, ACTION.settlePair, ACTION.sweep],
    [
      encodeAbiParameters(MINT, [pool.key, tickLower, tickUpper, liquidity, max, 0n, owner, "0x"]),
      encodeAbiParameters(PAIR, [ETH, USDC]),
      encodeAbiParameters(SWEEP, [ETH, owner]),
    ],
  );
  const data = encodeFunctionData({ abi: positionManagerAbi, functionName: "modifyLiquidities", args: [unlockData, BigInt(deadline)] });
  return makePlan(owner, deadline, [{ kind: "act", tx: { to: UNISWAP.positionManager, data, value: max } }], { action: "liquidity", poolId: pool.id, key: pool.key, amount, tickLower, tickUpper, liquidity });
}

/** A position the signer holds: what is in it now, and the range its price runs in. */
export type OwnPosition = { id: bigint; tickLower: number; tickUpper: number; liquidity: bigint };

/** Taking liquidity out gives back at least the position's principal at the price the card was built at, less this. */
export const WITHDRAW_SLIPPAGE_BPS = 100;

/**
 * The least a position may give back at `sqrtPriceX96`. Uniswap checks a burn's minimum against the principal, without
 * the fees it also pays out (v4-periphery SlippageCheck), so the minimum comes from the liquidity and not from a
 * simulated total.
 */
export function withdrawMin(p: OwnPosition, sqrtPriceX96: bigint): AmountPair {
  const { amount0, amount1 } = amountsForLiquidity(sqrtPriceX96, sqrtPriceAtTick(p.tickLower), sqrtPriceAtTick(p.tickUpper), p.liquidity);
  const least = (x: bigint) => (x * BigInt(10_000 - WITHDRAW_SLIPPAGE_BPS)) / 10_000n;
  return { eth: least(amount0), usdc: least(amount1) };
}

/** Closes the positions and takes everything in them, fees included, to the signer; each gives back at least its `min`. */
export function buildWithdrawPlan(account: Address, poolId: Hex, closing: readonly { id: bigint; min: AmountPair }[], nowSec: number): Plan<WithdrawFacts> {
  if (closing.length === 0) throw new Error("No position to close");
  const owner = getAddress(account);
  const deadline = nowSec + DEADLINE_SECONDS;
  const unlockData = unlock(
    [...closing.map(() => ACTION.burn), ACTION.takePair],
    [...closing.map(({ id, min }) => encodeAbiParameters(BURN, [id, min.eth, min.usdc, "0x"])), encodeAbiParameters(TAKE_PAIR, [ETH, USDC, owner])],
  );
  const data = encodeFunctionData({ abi: positionManagerAbi, functionName: "modifyLiquidities", args: [unlockData, BigInt(deadline)] });
  return makePlan(owner, deadline, [{ kind: "act", tx: { to: UNISWAP.positionManager, data, value: 0n } }], { action: "withdraw", poolId, tokenIds: closing.map((c) => c.id), mins: closing.map((c) => c.min) });
}

type Movement = { to: Address; value: bigint };
/** What the bytes say, checked against the plan's facts. `sendsEth`: the most that can leave with this transaction. */
export type DecodedOwnerPlan = { contract: string; to: Address; sendsEth: bigint; recipient: Address | null; lines: readonly (readonly [string, string])[] };

function unlockOf(data: Hex, codes: readonly number[], deadline: number): readonly Hex[] {
  const call = decodeFunctionData({ abi: positionManagerAbi, data });
  if (call.functionName !== "modifyLiquidities") unexpected(call.functionName);
  const [unlockData, until] = call.args;
  if (Number(until) !== deadline) unexpected("deadline");
  const [actions, params] = decodeAbiParameters(UNLOCK, unlockData);
  if (actions.toLowerCase() !== actionsHex(codes)) unexpected(`actions ${actions}`);
  if (params.length !== codes.length) unexpected(`${params.length} parameters`);
  return params;
}

const isPair = (c0: Address, c1: Address) => isAddressEqual(c0, ETH) && isAddressEqual(c1, USDC);

/** Reads the one transaction back from its bytes and checks it against what the card will say. */
export function decodeOwnerPlan(platform: Platform, plan: Plan<Exclude<Facts, { action: "swap" }>>): DecodedOwnerPlan {
  const { steps, facts, account } = plan;
  if (steps.length !== 1 || steps[0].kind !== "act") unexpected(`${steps.length} transactions`);
  const { to, data, value } = steps[0].tx;
  const at = (want: Address, name: string, sends: bigint): Movement => {
    if (!isAddressEqual(to, want)) unexpected(`not ${name}`);
    if (value !== sends) unexpected(`sends ${value} wei, the card says ${sends}`);
    return { to: want, value };
  };
  switch (facts.action) {
    case "open": {
      at(platform.hook, "OpenFeeHook", facts.watchFee);
      const call = decodeFunctionData({ abi: hookAbi, data });
      if (call.functionName !== "openPool") unexpected(call.functionName);
      const [sqrtPriceX96, fee] = call.args;
      if (sqrtPriceX96 !== facts.sqrtPriceX96 || fee !== facts.fee) unexpected("starting price or fee");
      return { contract: "OpenFeeHook", to: platform.hook, sendsEth: value, recipient: null, lines: [["Call", "openPool"]] };
    }
    case "fee": {
      at(platform.hook, "OpenFeeHook", facts.watchFee);
      const call = decodeFunctionData({ abi: hookAbi, data });
      if (call.functionName !== "setFee") unexpected(call.functionName);
      const [poolId, fee] = call.args;
      if (!sameId(poolId, facts.poolId) || fee !== facts.fee) unexpected("pool or fee");
      return { contract: "OpenFeeHook", to: platform.hook, sendsEth: value, recipient: null, lines: [["Call", "setFee"]] };
    }
    case "test": {
      at(platform.tester, "PoolTester", 0n);
      const call = decodeFunctionData({ abi: testerAbi, data });
      if (call.functionName !== "reopen") unexpected(call.functionName);
      if (!sameId(call.args[0], facts.poolId)) unexpected("pool");
      return { contract: "PoolTester", to: platform.tester, sendsEth: 0n, recipient: null, lines: [["Call", "reopen"]] };
    }
    case "liquidity": {
      at(UNISWAP.positionManager, "PositionManager", facts.amount + 1n);
      const [mint, settle, sweep] = unlockOf(data, [ACTION.mint, ACTION.settlePair, ACTION.sweep], plan.deadline);
      const [key, tickLower, tickUpper, liquidity, max0, max1, owner, hookData] = decodeAbiParameters(MINT, mint);
      if (!sameId(poolIdOf(key), facts.poolId)) unexpected("pool");
      if (!isAddressEqual(key.hooks, platform.hook) || key.fee !== DYNAMIC_FEE || !isPair(key.currency0, key.currency1)) unexpected("pool key");
      if (tickLower !== facts.tickLower || tickUpper !== facts.tickUpper || liquidity !== facts.liquidity) unexpected("range or liquidity");
      if (max0 !== value || max1 !== 0n) unexpected("maximum amounts");
      if (!isAddressEqual(owner, account)) unexpected(`position for ${owner}`);
      if (hookData !== "0x") unexpected("hook data");
      if (!isPair(...decodeAbiParameters(PAIR, settle))) unexpected("settled currencies");
      const [swept, sweptTo] = decodeAbiParameters(SWEEP, sweep);
      if (!isAddressEqual(swept, ETH) || !isAddressEqual(sweptTo, account)) unexpected("sweep");
      return { contract: "PositionManager", to: UNISWAP.positionManager, sendsEth: value, recipient: getAddress(owner), lines: [["Call", "mint position"]] };
    }
    case "withdraw": {
      at(UNISWAP.positionManager, "PositionManager", 0n);
      if (facts.mins.length !== facts.tokenIds.length) unexpected("minimums");
      const codes = [...facts.tokenIds.map(() => ACTION.burn), ACTION.takePair];
      const params = unlockOf(data, codes, plan.deadline);
      facts.tokenIds.forEach((id, i) => {
        const [tokenId, min0, min1, hookData] = decodeAbiParameters(BURN, params[i]);
        if (tokenId !== id || hookData !== "0x") unexpected("position");
        if (min0 !== facts.mins[i].eth || min1 !== facts.mins[i].usdc) unexpected("minimum amounts");
      });
      const [c0, c1, recipient] = decodeAbiParameters(TAKE_PAIR, params[params.length - 1]);
      if (!isPair(c0, c1) || !isAddressEqual(recipient, account)) unexpected("recipient");
      return { contract: "PositionManager", to: UNISWAP.positionManager, sendsEth: 0n, recipient: getAddress(recipient), lines: [["Call", "close positions"]] };
    }
  }
}

/** The pool a confirmed openPool created, from the hook's own event. */
export function openedPoolOf(platform: Platform, receipt: TransactionReceipt, account: Address): Hex | null {
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, platform.hook)) continue;
    try {
      const ev = decodeEventLog({ abi: hookAbi, eventName: "PoolOpened", data: log.data, topics: log.topics });
      if (isAddressEqual(ev.args.owner, account)) return ev.args.poolId;
    } catch {
      // another event
    }
  }
  return null;
}
