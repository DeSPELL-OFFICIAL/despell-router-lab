import { describe, expect, it } from "vitest";
import { canonical, valuesIn } from "./numbers";

const keys = (t: string) => valuesIn(t).values.map((v) => v.key);

describe("the values in a text", () => {
  it("reads a number one way however it is written", () => {
    expect(canonical("10")).toBe("10");
    expect(canonical("10.00")).toBe("10");
    expect(canonical("0.0032")).toBe("0.0032");
    expect(canonical("1,000")).toBe("1000");
    expect(canonical("0,5")).toBe("0.5");
    expect(canonical("1.2.3")).toBeNull();
  });

  it("keeps what each number is of", () => {
    expect(keys("Quote at block 10: 10 USDC for ≈ 0.0032 ETH, fee 0.05%.")).toEqual(["block:10", "usdc:10", "eth:0.0032", "%:0.05"]);
    expect(keys("블록 10에서 10 USDC가 약 0.0032 이더, 변경 2")).toEqual(["block:10", "usdc:10", "eth:0.0032", "change:2"]);
    expect(keys("2 s · 2 blocks, 2초, 10 blocks, 2 ms, 3 블록")).toEqual(["dur:s:2", "dur:block:2", "dur:s:2", "dur:block:10", "dur:ms:2", "dur:block:3"]);
    expect(keys("tx 0xAbC1 from 0x0000…9999")).toEqual(["hex:0xabc1", "hex:0x0000…9999"]);
  });

  it("says so when a number is of nothing known", () => {
    expect(valuesIn("9999 times more").odd).toBe(true);
    expect(valuesIn("1.2.3 ETH").odd).toBe(true);
    expect(valuesIn("10 USDC").odd).toBe(false);
    expect(valuesIn("٣ ETH").odd).toBe(true);
  });
});
