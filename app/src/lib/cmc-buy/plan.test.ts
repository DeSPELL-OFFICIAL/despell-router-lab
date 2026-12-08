import { decodeFunctionData, erc20Abi } from "viem";
import { describe, expect, it } from "vitest";
import { BASE_USDC, BUYER, DIAMOND, NVDAC, QUOTE, SWAP_DATA } from "./fixtures";
import { BuyPlanError, buildBuyPlan } from "./plan";

const wallet = (usdcBalance = BigInt(5_000_000), allowance = BigInt(0)) => ({ account: BUYER, usdcBalance, allowance });
const T0 = 1_764_693_900_000;

describe("buildBuyPlan", () => {
  it("approves exactly the amount to LI.FI's Diamond, then sends LI.FI's swap with no value", () => {
    const plan = buildBuyPlan({ quote: QUOTE, wallet: wallet(), quotedAtMs: T0 });
    expect(plan.steps.map((s) => s.kind)).toEqual(["approve", "swap"]);
    const approve = plan.steps[0]!.tx;
    expect(approve.to).toBe(BASE_USDC);
    expect(approve.value).toBe(BigInt(0));
    const call = decodeFunctionData({ abi: erc20Abi, data: approve.data });
    expect(call.functionName).toBe("approve");
    expect(call.args).toEqual([DIAMOND, BigInt(1_000_000)]);
    expect(plan.steps[1]!.tx).toEqual({ to: DIAMOND, data: SWAP_DATA, value: BigInt(0) });
    expect(plan).toMatchObject({ amountIn: BigInt(1_000_000), expectedOut: BigInt(659_474), minOut: BigInt(656_177), deadline: Math.floor((T0 + 180_000) / 1000) });
    expect(plan.token).toEqual({ address: NVDAC, symbol: "NVDAc", decimals: 8 });
  });

  it("skips the approval when the allowance already covers the amount, and never raises it", () => {
    expect(buildBuyPlan({ quote: QUOTE, wallet: wallet(BigInt(5_000_000), BigInt(1_000_000)), quotedAtMs: T0 }).steps.map((s) => s.kind)).toEqual(["swap"]);
    expect(buildBuyPlan({ quote: QUOTE, wallet: wallet(BigInt(5_000_000), BigInt(999_999)), quotedAtMs: T0 }).steps.map((s) => s.kind)).toEqual(["approve", "swap"]);
  });

  it("gives a different id to a different quote, wallet state or deadline", () => {
    const a = buildBuyPlan({ quote: QUOTE, wallet: wallet(), quotedAtMs: T0 }).id;
    expect(buildBuyPlan({ quote: QUOTE, wallet: wallet(), quotedAtMs: T0 }).id).toBe(a);
    expect(buildBuyPlan({ quote: QUOTE, wallet: wallet(), quotedAtMs: T0 + 1000 }).id).not.toBe(a);
    expect(buildBuyPlan({ quote: { ...QUOTE, id: "other" }, wallet: wallet(), quotedAtMs: T0 }).id).not.toBe(a);
    expect(buildBuyPlan({ quote: QUOTE, wallet: wallet(BigInt(5_000_000), BigInt(1_000_000)), quotedAtMs: T0 }).id).not.toBe(a);
  });

  it("refuses a quote that would reach anything but this chain's USDC and LI.FI's Diamond", () => {
    const other = "0x000000000000000000000000000000000000bEEF";
    for (const quote of [
      { ...QUOTE, spender: other },
      { ...QUOTE, tx: { ...QUOTE.tx, to: other } },
      { ...QUOTE, pay: { ...QUOTE.pay, address: other } },
      { ...QUOTE, pay: { ...QUOTE.pay, decimals: 18 } },
      { ...QUOTE, tx: { ...QUOTE.tx, value: "1" as "0" } },
      { ...QUOTE, tx: { ...QUOTE.tx, data: "0x" } },
      { ...QUOTE, account: other },
      { ...QUOTE, chainId: 10 },
      { ...QUOTE, receive: { ...QUOTE.receive, minAmount: "659475" } },
      { ...QUOTE, receive: { ...QUOTE.receive, minAmount: "0" } },
      { ...QUOTE, pay: { ...QUOTE.pay, amount: "1.5" } },
    ]) {
      expect(() => buildBuyPlan({ quote, wallet: wallet(), quotedAtMs: T0 })).toThrow(BuyPlanError);
    }
  });

  it("refuses when the wallet holds less USDC than the buy", () => {
    expect(() => buildBuyPlan({ quote: QUOTE, wallet: wallet(BigInt(999_999)), quotedAtMs: T0 })).toThrow(/not enough USDC/);
  });
});
