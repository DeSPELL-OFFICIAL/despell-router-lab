import { describe, expect, it } from "vitest";
import { amountsForLiquidity, ethOnlyRange, liquidityForAmount0, MAX_TICK, MIN_TICK, sqrtPriceAtTick } from "./ticks";

describe("tick arithmetic, against Uniswap's own constants", () => {
  it("matches TickMath at its ends, at 0, and at ticks read from chain", () => {
    expect(sqrtPriceAtTick(MIN_TICK)).toBe(4295128739n); // MIN_SQRT_PRICE
    expect(sqrtPriceAtTick(MAX_TICK)).toBe(1461446703485210103287273052203988822378723970342n); // MAX_SQRT_PRICE
    expect(sqrtPriceAtTick(0)).toBe(1n << 96n);
    // v4-core TickMath.t.sol
    expect(sqrtPriceAtTick(MIN_TICK + 1)).toBe(4295343490n);
    expect(sqrtPriceAtTick(MAX_TICK - 1)).toBe(1461373636630004318706518188784493106690254656249n);
    expect(sqrtPriceAtTick(50)).toBe(79426470787362580746886972461n);
    expect(sqrtPriceAtTick(-50)).toBe(79030349367926598376800521322n);
    expect(sqrtPriceAtTick(250_000)).toBe(21246587762933397357449903968194344n);
    expect(sqrtPriceAtTick(-250_000)).toBe(295440463448801648376846n);
    expect(() => sqrtPriceAtTick(MAX_TICK + 1)).toThrow();
  });

  it("rounds liquidity down, as LiquidityAmounts does", () => {
    const lo = sqrtPriceAtTick(0);
    const hi = sqrtPriceAtTick(600);
    const l = liquidityForAmount0(lo, hi, 10n ** 15n);
    expect(liquidityForAmount0(hi, lo, 10n ** 15n)).toBe(l);
    // The ETH this liquidity owes is never more than the amount, and within one part in a billion of it.
    const owed = (l * (hi - lo) * (1n << 96n)) / hi / lo;
    expect(owed <= 10n ** 15n).toBe(true);
    expect(10n ** 15n - owed < 10n ** 6n).toBe(true);
  });

  it("puts the range strictly above the price, on the pool's own spacing", () => {
    expect(ethOnlyRange(-202_230, 60)).toEqual({ tickLower: -202_200, tickUpper: -201_600 });
    expect(ethOnlyRange(-202_200, 60)).toEqual({ tickLower: -202_140, tickUpper: -201_540 });
    expect(ethOnlyRange(-1, 61)).toEqual({ tickLower: 0, tickUpper: 610 });
    expect(ethOnlyRange(0, 61)).toEqual({ tickLower: 61, tickUpper: 671 });
    expect(() => ethOnlyRange(887_200, 60)).toThrow();
  });

  it("gives back what a removal gives: all ETH below the range, all USDC above it, some of both inside", () => {
    const lo = sqrtPriceAtTick(-202_200);
    const hi = sqrtPriceAtTick(-202_100);
    const L = liquidityForAmount0(lo, hi, 10n ** 15n);
    const below = amountsForLiquidity(sqrtPriceAtTick(-202_300), lo, hi, L);
    expect(below.amount1).toBe(0n);
    // Rounded down twice: never more than was put in, and at most a few wei less.
    expect(below.amount0 <= 10n ** 15n && below.amount0 > 10n ** 15n - 10n ** 6n).toBe(true);
    const above = amountsForLiquidity(sqrtPriceAtTick(-202_000), lo, hi, L);
    expect(above).toEqual({ amount0: 0n, amount1: (L * (hi - lo)) >> 96n });
    const inside = amountsForLiquidity(sqrtPriceAtTick(-202_150), lo, hi, L);
    expect(inside.amount0 > 0n && inside.amount1 > 0n && inside.amount0 < below.amount0 && inside.amount1 < above.amount1).toBe(true);
    // At the range's own edge it is all one coin.
    expect(amountsForLiquidity(lo, lo, hi, L)).toEqual(below);
    expect(amountsForLiquidity(hi, lo, hi, L)).toEqual(above);
  });
});
