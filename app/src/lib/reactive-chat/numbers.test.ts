import { describe, expect, it } from "vitest";
import { allowedFrom, canonical, madeUp, numbersIn } from "./numbers";

describe("numbers the model may say", () => {
  it("reads a number one way however it is written", () => {
    expect(canonical("10")).toBe("10");
    expect(canonical("10.00")).toBe("10");
    expect(canonical("0.0032")).toBe("0.0032");
    expect(canonical("1,000")).toBe("1000");
    expect(canonical("0,5")).toBe("0.5");
    expect(numbersIn("Pool A paid 0.0032 ETH in 2 s, tx 0xAbC1…ffff").numbers).toEqual(["0.0032", "2"]);
    expect(numbersIn("tx 0xAbC1").hex).toEqual(["0xabc1"]);
  });

  it("finds a number or a hash the sources do not have", () => {
    const allowed = allowedFrom(["Quote at block 10: 10 USDC for ≈ 0.0032 ETH through Pool B, fee 0.05%.", "transaction 0xcccc1234"]);
    expect(madeUp("풀 B로 10 USDC가 약 0.0032 ETH가 돼요. 수수료는 0.05%예요.", allowed)).toEqual([]);
    expect(madeUp("You get 0.0033 ETH.", allowed)).toEqual(["0.0033"]);
    expect(madeUp("It took 1 second.", allowed)).toEqual(["1"]);
    expect(madeUp("See 0xcccc1234.", allowed)).toEqual([]);
    expect(madeUp("See 0xdead.", allowed)).toEqual(["0xdead"]);
    expect(madeUp("About 0.003 ETH.", allowed)).toEqual(["0.003"]);
  });
});
