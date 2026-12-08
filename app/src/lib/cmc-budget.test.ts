import { describe, expect, it } from "vitest";
import { createQuoteBudget } from "./cmc-budget";

describe("quote budget", () => {
  it("reserves whole measurements and refuses one that does not fit", () => {
    const t = 0;
    const budget = createQuoteBudget(30, 60_000, () => t);
    expect(budget.take(13)).toBe(true);
    expect(budget.take(15)).toBe(true);
    // 28 used: a 3-quote stock no longer fits, and nothing is reserved for it.
    expect(budget.take(3)).toBe(false);
    expect(budget.take(2)).toBe(true);
    expect(budget.take(1)).toBe(false);
  });

  it("opens again when the window ends, and says when that is", () => {
    let t = 1_000;
    const budget = createQuoteBudget(10, 60_000, () => t);
    expect(budget.take(10)).toBe(true);
    expect(budget.opensAt()).toBe(61_000);
    t = 60_999;
    expect(budget.take(1)).toBe(false);
    t = 61_000;
    expect(budget.take(10)).toBe(true);
    expect(budget.opensAt()).toBe(121_000);
  });

  it("gives back only into the window it was taken from", () => {
    let t = 0;
    const budget = createQuoteBudget(2, 60_000, () => t);
    expect(budget.take(2)).toBe(true);
    const end = budget.opensAt();
    budget.giveBack(1, end);
    expect(budget.take(1)).toBe(true);
    expect(budget.take(1)).toBe(false);
    t = 60_000; // a new window: giving back what the old one took adds nothing
    expect(budget.take(2)).toBe(true);
    budget.giveBack(2, end);
    expect(budget.fits(1)).toBe(false);
  });

  it("fits only looks", () => {
    const budget = createQuoteBudget(10, 60_000, () => 0);
    expect(budget.fits(10)).toBe(true);
    expect(budget.fits(11)).toBe(false);
    expect(budget.take(4)).toBe(true);
    expect(budget.fits(6)).toBe(true);
    expect(budget.fits(7)).toBe(false);
  });

  it("refuses a count that is not a whole number", () => {
    const budget = createQuoteBudget(10, 60_000);
    expect(() => budget.take(-1)).toThrow();
    expect(() => budget.take(1.5)).toThrow();
    expect(() => budget.fits(-1)).toThrow();
  });
});
