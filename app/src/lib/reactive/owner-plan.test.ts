import { concatHex, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, parseAbi, parseAbiParameters, type Address, type Hex, type TransactionReceipt } from "viem";
import { describe, expect, it } from "vitest";
import { hookAbi } from "./abi";
import { OWNER, PLATFORM, pool, START_PRICE, T } from "./fixture";
import { buildFeePlan, buildLiquidityPlan, buildOpenPlan, buildTestPlan, buildWithdrawPlan, decodeOwnerPlan, openedPoolOf, withdrawMin } from "./owner-plan";
import type { Facts, Plan } from "./plan";
import { DYNAMIC_FEE, ETH, USDC } from "./platform";
import { amountsForLiquidity, sqrtPriceAtTick } from "./ticks";

/* The bytes, decoded with ABIs written out here and not shared with the app. */
const HOOK = parseAbi(["function openPool(uint160 sqrtPriceX96, uint24 fee) payable", "function setFee(bytes32 poolId, uint24 newFee) payable"]);
const TESTER = parseAbi(["function reopen(bytes32 poolId)"]);
const POSM = parseAbi(["function modifyLiquidities(bytes unlockData, uint256 deadline) payable"]);
const POSITION_MANAGER = getAddress("0x4B2C77d209D3405F41a037Ec6c77F7F5b8e2ca80");
const KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
const OTHER: Address = getAddress("0x9999999999999999999999999999999999999999");

const WATCH = 200_000_000_000_000n;
const p = pool(2, { tick: -202_230 });
const openPlan = buildOpenPlan(PLATFORM, OWNER, { sqrtPriceX96: START_PRICE, fee: 500, watchFee: WATCH }, T);
const feePlan = buildFeePlan(PLATFORM, OWNER, p, 100_000, WATCH, T);
const testPlan = buildTestPlan(PLATFORM, OWNER, p.id, T);
const addPlan = buildLiquidityPlan(OWNER, p, 10n ** 15n, T);
const MIN7 = { eth: 70n, usdc: 5n };
const MIN9 = { eth: 90n, usdc: 0n };
const outPlan = buildWithdrawPlan(OWNER, p.id, [{ id: 7n, min: MIN7 }, { id: 9n, min: MIN9 }], T);

describe("an owner's transactions", () => {
  it("open: the hook, with the watch fee, at the price and fee on the card", () => {
    const [{ tx }] = openPlan.steps;
    expect([tx.to, tx.value]).toEqual([PLATFORM.hook, WATCH]);
    expect(decodeFunctionData({ abi: HOOK, data: tx.data })).toEqual({ functionName: "openPool", args: [START_PRICE, 500] });
    // 1650.83 USDC for one ETH.
    expect((Number(START_PRICE) / 2 ** 96) ** 2 * 1e12).toBeCloseTo(1650.83, 1);
  });

  it("fee: the hook, with the watch fee; never the fee the pool already has", () => {
    const [{ tx }] = feePlan.steps;
    expect([tx.to, tx.value]).toEqual([PLATFORM.hook, WATCH]);
    expect(decodeFunctionData({ abi: HOOK, data: tx.data })).toEqual({ functionName: "setFee", args: [p.id, 100_000] });
    expect(() => buildFeePlan(PLATFORM, OWNER, p, 500, WATCH, T)).toThrow();
  });

  it("test: the tester, sending nothing", () => {
    const [{ tx }] = testPlan.steps;
    expect([tx.to, tx.value]).toEqual([PLATFORM.tester, 0n]);
    expect(decodeFunctionData({ abi: TESTER, data: tx.data }).args).toEqual([p.id]);
  });

  it("liquidity: mint, settle, sweep; ETH only, above the price, owned by the signer", () => {
    const [{ tx }] = addPlan.steps;
    expect([tx.to, tx.value]).toEqual([POSITION_MANAGER, 10n ** 15n + 1n]);
    const [unlockData, deadline] = decodeFunctionData({ abi: POSM, data: tx.data }).args;
    expect(deadline).toBe(BigInt(T + 600));
    const [actions, params] = decodeAbiParameters(parseAbiParameters("bytes, bytes[]"), unlockData);
    expect(actions).toBe("0x020d14");
    const [key, lower, upper, liquidity, max0, max1, owner, hookData] = decodeAbiParameters(parseAbiParameters(`${KEY}, int24, int24, uint256, uint128, uint128, address, bytes`), params[0]);
    expect(key).toEqual({ currency0: ETH, currency1: USDC, fee: DYNAMIC_FEE, tickSpacing: 62, hooks: PLATFORM.hook });
    expect([lower % 62, upper % 62].map(Math.abs)).toEqual([0, 0]);
    expect(lower > p.tick && lower - 62 <= p.tick).toBe(true);
    expect(liquidity > 0n).toBe(true);
    expect([max0, max1, owner, hookData]).toEqual([10n ** 15n + 1n, 0n, OWNER, "0x"]);
    expect(decodeAbiParameters(parseAbiParameters("address, address"), params[1])).toEqual([ETH, USDC]);
    expect(decodeAbiParameters(parseAbiParameters("address, address"), params[2])).toEqual([ETH, OWNER]);
  });

  it("withdraw: closes each position and takes both currencies to the signer", () => {
    const [{ tx }] = outPlan.steps;
    expect([tx.to, tx.value]).toEqual([POSITION_MANAGER, 0n]);
    const [actions, params] = decodeAbiParameters(parseAbiParameters("bytes, bytes[]"), decodeFunctionData({ abi: POSM, data: tx.data }).args[0]);
    expect(actions).toBe("0x030311");
    expect(params.slice(0, 2).map((x) => decodeAbiParameters(parseAbiParameters("uint256, uint128, uint128, bytes"), x))).toEqual([
      [7n, 70n, 5n, "0x"],
      [9n, 90n, 0n, "0x"],
    ]);
    expect(decodeAbiParameters(parseAbiParameters("address, address, address"), params[2])).toEqual([ETH, USDC, OWNER]);
    expect(() => buildWithdrawPlan(OWNER, p.id, [], T)).toThrow();
  });

  it("decode to what the card says", () => {
    expect(decodeOwnerPlan(PLATFORM, openPlan)).toMatchObject({ contract: "OpenFeeHook", sendsEth: WATCH });
    expect(decodeOwnerPlan(PLATFORM, feePlan)).toMatchObject({ contract: "OpenFeeHook", sendsEth: WATCH });
    expect(decodeOwnerPlan(PLATFORM, testPlan)).toMatchObject({ contract: "PoolTester", sendsEth: 0n });
    expect(decodeOwnerPlan(PLATFORM, addPlan)).toMatchObject({ contract: "PositionManager", sendsEth: 10n ** 15n + 1n, recipient: OWNER });
    expect(decodeOwnerPlan(PLATFORM, outPlan)).toMatchObject({ contract: "PositionManager", sendsEth: 0n, recipient: OWNER });
  });
});

describe("a transaction whose bytes say anything else is not shown", () => {
  type P = Plan<Exclude<Facts, { action: "swap" }>>;
  const withTx = (plan: P, tx: Partial<P["steps"][number]["tx"]>): P => ({ ...plan, steps: [{ kind: "act", tx: { ...plan.steps[0].tx, ...tx } }] });
  const posm = (actions: Hex, params: Hex[], deadline = T + 600) =>
    encodeFunctionData({ abi: POSM, functionName: "modifyLiquidities", args: [encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), [actions, params]), BigInt(deadline)] });
  const mint = (over: { hooks?: Address; spacing?: number; lower?: number; liquidity?: bigint; max0?: bigint; max1?: bigint; owner?: Address; hookData?: Hex }) =>
    encodeAbiParameters(parseAbiParameters(`${KEY}, int24, int24, uint256, uint128, uint128, address, bytes`), [
      { currency0: ETH, currency1: USDC, fee: DYNAMIC_FEE, tickSpacing: over.spacing ?? 62, hooks: over.hooks ?? PLATFORM.hook },
      over.lower ?? addPlan.facts.tickLower,
      addPlan.facts.tickUpper,
      over.liquidity ?? addPlan.facts.liquidity,
      over.max0 ?? 10n ** 15n + 1n,
      over.max1 ?? 0n,
      over.owner ?? OWNER,
      over.hookData ?? "0x",
    ]);
  const settle = encodeAbiParameters(parseAbiParameters("address, address"), [ETH, USDC]);
  const sweep = (to: Address) => encodeAbiParameters(parseAbiParameters("address, address"), [ETH, to]);
  const add = (m: Hex, s: Hex = sweep(OWNER), actions: Hex = "0x020d14", deadline?: number) => withTx(addPlan, { data: posm(actions, [m, settle, s], deadline) });
  const burn = (id: bigint, min = id === 7n ? MIN7 : MIN9) => encodeAbiParameters(parseAbiParameters("uint256, uint128, uint128, bytes"), [id, min.eth, min.usdc, "0x"]);
  const take = (to: Address) => encodeAbiParameters(parseAbiParameters("address, address, address"), [ETH, USDC, to]);
  const cases: [string, P][] = [
    ["open: more ETH than the watch fee", withTx(openPlan, { value: WATCH + 1n })],
    ["open: another contract", withTx(openPlan, { to: OTHER })],
    ["open: another price", withTx(openPlan, { data: encodeFunctionData({ abi: HOOK, functionName: "openPool", args: [1n << 96n, 500] }) })],
    ["open: another fee", withTx(openPlan, { data: encodeFunctionData({ abi: HOOK, functionName: "openPool", args: [START_PRICE, 501] }) })],
    ["open: a fee change instead", withTx(openPlan, { data: feePlan.steps[0].tx.data })],
    ["fee: another pool", withTx(feePlan, { data: encodeFunctionData({ abi: HOOK, functionName: "setFee", args: [pool(1).id, 100_000] }) })],
    ["fee: another fee", withTx(feePlan, { data: encodeFunctionData({ abi: HOOK, functionName: "setFee", args: [p.id, 999_999] }) })],
    ["test: another pool", withTx(testPlan, { data: encodeFunctionData({ abi: TESTER, functionName: "reopen", args: [pool(1).id] }) })],
    ["test: sends ETH", withTx(testPlan, { value: 1n })],
    ["liquidity: more ETH", withTx(addPlan, { value: 2n * 10n ** 15n })],
    ["liquidity: for someone else", add(mint({ owner: OTHER }))],
    ["liquidity: another hook", add(mint({ hooks: OTHER }))],
    ["liquidity: another pool", add(mint({ spacing: 61 }))],
    ["liquidity: another range", add(mint({ lower: addPlan.facts.tickLower - 62 }))],
    ["liquidity: other liquidity", add(mint({ liquidity: 1n }))],
    ["liquidity: takes USDC", add(mint({ max1: 1n }))],
    ["liquidity: hook data", add(mint({ hookData: "0x01" }))],
    ["liquidity: the rest goes elsewhere", add(mint({}), sweep(OTHER))],
    ["liquidity: another action", add(mint({}), sweep(OWNER), "0x020d11")],
    ["liquidity: an extra action", withTx(addPlan, { data: posm("0x020d1414", [mint({}), settle, sweep(OWNER), sweep(OTHER)]) })],
    ["liquidity: a later deadline", add(mint({}), sweep(OWNER), "0x020d14", T + 6_000)],
    ["withdraw: another position", withTx(outPlan, { data: posm("0x030311", [burn(7n), burn(8n), take(OWNER)]) })],
    ["withdraw: to someone else", withTx(outPlan, { data: posm("0x030311", [burn(7n), burn(9n), take(OTHER)]) })],
    ["withdraw: sends ETH", withTx(outPlan, { value: 1n })],
    ["withdraw: a smaller minimum", withTx(outPlan, { data: posm("0x030311", [burn(7n, { eth: 0n, usdc: 5n }), burn(9n), take(OWNER)]) })],
    ["withdraw: the minimums swapped", withTx(outPlan, { data: posm("0x030311", [burn(7n, MIN9), burn(9n, MIN7), take(OWNER)]) })],
    ["two transactions", { ...openPlan, steps: [openPlan.steps[0], openPlan.steps[0]] }],
  ];
  it.each(cases)("%s", (_what, bad) => {
    expect(() => decodeOwnerPlan(PLATFORM, bad)).toThrow(/Unexpected transaction/u);
  });
  it("and the same shapes, untouched, do decode", () => {
    expect(() => decodeOwnerPlan(PLATFORM, add(mint({})))).not.toThrow();
    expect(() => decodeOwnerPlan(PLATFORM, withTx(outPlan, { data: posm(concatHex(["0x0303", "0x11"]), [burn(7n), burn(9n), take(OWNER)]) }))).not.toThrow();
  });
});

describe("the pool a confirmed opening created", () => {
  const log = (owner: Address, address: Address = PLATFORM.hook) => ({
    address,
    topics: encodeEventTopics({ abi: hookAbi, eventName: "PoolOpened", args: { poolId: p.id, owner } }),
    data: encodeAbiParameters(parseAbiParameters("int24, uint160, uint24"), [62, 1n, 500]),
  });
  const receipt = (...logs: ReturnType<typeof log>[]) => ({ logs }) as unknown as TransactionReceipt;
  it("comes from the hook's own event, for this wallet", () => {
    expect(openedPoolOf(PLATFORM, receipt(log(OWNER)), OWNER)).toBe(p.id);
    expect(openedPoolOf(PLATFORM, receipt(log(OTHER)), OWNER)).toBeNull();
    expect(openedPoolOf(PLATFORM, receipt(log(OWNER, OTHER)), OWNER)).toBeNull();
  });

  it("withdraw: the least a position may give back is its principal at the price, less 1%", () => {
    const position = { id: 1n, tickLower: -202_200, tickUpper: -202_100, liquidity: 10n ** 12n };
    const { eth, usdc } = withdrawMin(position, p.sqrtPriceX96);
    const all = withdrawMin(position, sqrtPriceAtTick(-202_300));
    const none = withdrawMin(position, sqrtPriceAtTick(-202_000));
    expect(all.usdc).toBe(0n);
    expect(none.eth).toBe(0n);
    // At the pool's price the position is all ETH (the range is above it), so the least back is 99% of it.
    const full = amountsForLiquidity(p.sqrtPriceX96, sqrtPriceAtTick(-202_200), sqrtPriceAtTick(-202_100), position.liquidity);
    expect([eth, usdc]).toEqual([(full.amount0 * 9_900n) / 10_000n, (full.amount1 * 9_900n) / 10_000n]);
  });
});
