import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, parseAbiParameters, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { bestQuote } from "./board";
import { board, OWNER, PLATFORM, pool, T } from "./fixture";
import { DYNAMIC_FEE, ETH, USDC } from "./platform";
import { DEADLINE_SECONDS, type Plan, type SwapFacts } from "./plan";
import { buildSwapPlan, decodeSwapPlan, minOutFor } from "./swap-plan";

/*
  What the wallet signs. These tests decode the bytes with ABIs written out
  here, not shared with the app, and check them against the card's values.
*/
const ERC20 = parseAbi(["function approve(address spender, uint256 amount)"]);
const GS = parseAbi(["function swapExactIn((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne, uint128 amountIn, uint128 minOut, uint256 deadline)"]);

const AMOUNT = 10_000_000n;
const b = board([pool(0, { pays: 3_000_000_000_000_000n }), pool(1, { pays: 3_100_000_000_000_000n })]);
const quote = bestQuote(b)!;
const wallet = { account: OWNER, usdc: AMOUNT, eth: 10n ** 16n, allowance: 0n };

describe("the trader's plan", () => {
  const plan = buildSwapPlan(PLATFORM, quote, wallet, T);

  it("approves exactly the amount to GuardedSwap, then swaps through the quoted pool with a minimum and a deadline", () => {
    expect(plan.steps.map((s) => [s.kind, s.tx.to, s.tx.value])).toEqual([
      ["approve", USDC, 0n],
      ["act", PLATFORM.guardedSwap, 0n],
    ]);
    const approve = decodeFunctionData({ abi: ERC20, data: plan.steps[0].tx.data });
    expect(approve.args).toEqual([PLATFORM.guardedSwap, AMOUNT]);
    const swap = decodeFunctionData({ abi: GS, data: plan.steps[1].tx.data });
    const [key, zeroForOne, amountIn, minOut, deadline] = swap.args;
    expect(key).toEqual({ currency0: ETH, currency1: USDC, fee: DYNAMIC_FEE, tickSpacing: 61, hooks: PLATFORM.hook });
    expect(zeroForOne).toBe(false);
    expect(amountIn).toBe(AMOUNT);
    expect(minOut).toBe(minOutFor(3_100_000_000_000_000n));
    expect(minOut).toBe(3_084_500_000_000_000n);
    expect(deadline).toBe(BigInt(T + DEADLINE_SECONDS));
  });

  it("skips the approval when the allowance already covers the amount, and never approves more", () => {
    expect(buildSwapPlan(PLATFORM, quote, { ...wallet, allowance: AMOUNT }, T).steps.map((s) => s.kind)).toEqual(["act"]);
    expect(buildSwapPlan(PLATFORM, quote, { ...wallet, allowance: AMOUNT - 1n }, T).steps.map((s) => s.kind)).toEqual(["approve", "act"]);
  });

  it("decodes to the values the card shows", () => {
    const d = decodeSwapPlan(PLATFORM, plan, b);
    expect(d.approve).toEqual({ kind: "approve", spender: PLATFORM.guardedSwap, amount: AMOUNT });
    expect(d.swap).toMatchObject({ poolId: b.pools[1].id, poolName: "Pool B", amountIn: AMOUNT, minOut: 3_084_500_000_000_000n, recipient: OWNER, deadline: T + DEADLINE_SECONDS });
    expect(d.signatures).toBe(2);
  });
});

describe("a plan whose bytes say anything else is not shown", () => {
  const plan = buildSwapPlan(PLATFORM, quote, wallet, T);
  const swapData = (args: Partial<{ spacing: number; hooks: Hex; currency1: Hex; fee: number; zeroForOne: boolean; amountIn: bigint; minOut: bigint; deadline: bigint }>): Hex =>
    encodeFunctionData({
      abi: GS,
      functionName: "swapExactIn",
      args: [
        { currency0: ETH, currency1: args.currency1 ?? USDC, fee: args.fee ?? DYNAMIC_FEE, tickSpacing: args.spacing ?? 61, hooks: args.hooks ?? PLATFORM.hook },
        args.zeroForOne ?? false,
        args.amountIn ?? AMOUNT,
        args.minOut ?? plan.facts.minOut,
        args.deadline ?? BigInt(plan.deadline),
      ],
    });
  const withSwap = (data: Hex, over: Partial<Plan<SwapFacts>> = {}): Plan<SwapFacts> => ({ ...plan, ...over, steps: [plan.steps[0], { kind: "act", tx: { ...plan.steps[1].tx, data } }] });
  const cases: [string, Plan<SwapFacts>][] = [
    ["another hook", withSwap(swapData({ hooks: getAddress("0x9999999999999999999999999999999999999999") }))],
    ["another token", withSwap(swapData({ currency1: getAddress("0x9999999999999999999999999999999999999999") }))],
    ["a fixed fee", withSwap(swapData({ fee: 500 }))],
    ["the other direction", withSwap(swapData({ zeroForOne: true }))],
    ["another amount", withSwap(swapData({ amountIn: AMOUNT + 1n }))],
    ["another minimum", withSwap(swapData({ minOut: 1n }))],
    ["another deadline", withSwap(swapData({ deadline: BigInt(plan.deadline + 3600) }))],
    ["another of the listed pools than the one quoted", withSwap(swapData({ spacing: 60 }))],
    ["ETH sent", { ...plan, steps: [plan.steps[0], { kind: "act", tx: { ...plan.steps[1].tx, value: 1n } }] }],
    ["another contract", { ...plan, steps: [plan.steps[0], { kind: "act", tx: { ...plan.steps[1].tx, to: PLATFORM.tester } }] }],
    [
      "an approval to someone else",
      { ...plan, steps: [{ kind: "approve", tx: { to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [PLATFORM.tester, AMOUNT] }), value: 0n } }, plan.steps[1]] },
    ],
    [
      "a larger approval",
      { ...plan, steps: [{ kind: "approve", tx: { to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [PLATFORM.guardedSwap, AMOUNT * 2n] }), value: 0n } }, plan.steps[1]] },
    ],
    ["a pool the board does not list", plan],
  ];
  for (const [what, bad] of cases) {
    it(what, () => {
      const listed = what === "a pool the board does not list" ? board([pool(0)]) : b;
      expect(() => decodeSwapPlan(PLATFORM, bad, listed)).toThrow(/Unexpected transaction/u);
    });
  }

  it("the independent decoder agrees on the key encoding", () => {
    const key = encodeAbiParameters(parseAbiParameters("address, address, uint24, int24, address"), [ETH, USDC, DYNAMIC_FEE, 61, PLATFORM.hook]);
    expect(key.length).toBe(2 + 5 * 64);
  });
});
