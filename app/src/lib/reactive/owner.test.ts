import { describe, expect, it } from "vitest";
import { fresh, narrowed, OWNER, pool, T } from "./fixture";
import { FAIR_FEE, HIGH_FEE, lateReasons, markWaitLine, OUTCOMES, outcomeOf, ownerNow, readingProblem, stepStates, unknownWhat, type OwnerFacts } from "./owner";
import { finishedLine, refusalHash, refusalRecord, refusalSeen } from "./owner-view";

const passes = { outcome: "Passed", retryAt: null, lossBps: 10 } as const;
const facts = (over: Partial<OwnerFacts> = {}): OwnerFacts => ({
  account: OWNER,
  rightNetwork: true,
  ready: true,
  pool: fresh(2, { mark: { change: 1 } }),
  fillsTrial: true,
  feeCap: 10_000,
  now: T,
  preview: passes,
  passedOnce: false,
  refusalSeen: false,
  ...over,
});
const step = (f: OwnerFacts) => {
  const n = ownerNow(f);
  return n.kind === "step" ? n.step : n.kind;
};
const open = (change: number, lpFee = FAIR_FEE) => pool(2, { change, lpFee });
/** The fee went up and Reactive has not answered. */
const changed = pool(2, { change: 2, lpFee: HIGH_FEE, mark: { change: 1 } });
const closedHigh = narrowed(2, 1, { change: 2, lpFee: HIGH_FEE });
const closedFair = narrowed(2, 9, { change: 3, lpFee: FAIR_FEE });

describe("the owner's scenario, step by step", () => {
  it("walks the whole path from what the chain says", () => {
    expect(step(facts({ account: null }))).toBe("connect");
    expect(step(facts({ rightNetwork: false }))).toBe("switch");
    expect(step(facts({ ready: false }))).toBe("reading");
    expect(step(facts({ pool: null, fillsTrial: null }))).toBe("open");
    expect(step(facts({ fillsTrial: null }))).toBe("reading");
    expect(step(facts({ fillsTrial: false }))).toBe("liquidity");
    expect(step(facts())).toBe("first-test");
    expect(step(facts({ pool: open(1) }))).toBe("raise");
    expect(step(facts({ pool: changed }))).toBe("mark");
    expect(step(facts({ pool: closedHigh }))).toBe("refuse");
    expect(step(facts({ pool: closedHigh, refusalSeen: true }))).toBe("restore");
    expect(step(facts({ pool: closedFair, refusalSeen: true }))).toBe("retest");
    expect(step(facts({ pool: open(3), refusalSeen: true }))).toBe("finished");
  });

  it("setting the fee back does not open the pool: the mark stays until the test passes", () => {
    const f = facts({ pool: closedFair, preview: { outcome: "NotStable", retryAt: T + 20, lossBps: 0 } });
    expect(step(f)).toBe("retest");
    expect(stepStates(f).retest).toBe("now");
  });

  it("every step before the current one is done, and the rest wait", () => {
    expect(stepStates(facts({ pool: open(1) }))).toEqual({ open: "done", liquidity: "done", "first-test": "done", raise: "now", mark: "later", refuse: "later", restore: "later", retest: "later" });
  });

  it("does not call the test passed, or the refusal seen, when nobody vouches for it", () => {
    const raisedFirst = facts({ pool: closedHigh, refusalSeen: true });
    expect(stepStates(raisedFirst)["first-test"]).toBe("later");
    expect(stepStates({ ...raisedFirst, passedOnce: null })["first-test"]).toBe("unknown");
    expect(stepStates({ ...raisedFirst, passedOnce: true })["first-test"]).toBe("done");
    expect(stepStates(facts({ pool: closedFair })).refuse).toBe("unknown");
  });
});

describe("waiting for the test", () => {
  const wait = (f: OwnerFacts) => {
    const n = ownerNow(f);
    return n.kind === "step" ? n.wait : null;
  };
  it("counts down by the chain's clock", () => {
    expect(wait(facts({ preview: { outcome: "NotStable", retryAt: T + 25, lossBps: 0 } }))).toBe("quiet time: 25 s left");
    expect(wait(facts({ preview: { outcome: "NotStable", retryAt: T, lossBps: 0 } }))).toBe("quiet time: almost over");
    expect(wait(facts())).toBeNull();
  });
  it("an unreported change comes before the quiet time", () => {
    const f = facts({ pool: narrowed(2, 9, { change: 3, lpFee: FAIR_FEE, mark: { change: 2 } }), preview: { outcome: "NotReported", retryAt: null, lossBps: 0 } });
    expect(wait(f)).toBe("waiting for Reactive to report the newest change");
  });
  it("gives the contract's reason when it is not about time, and never passes on an unknown answer", () => {
    expect(wait(facts({ preview: { outcome: "LossTooHigh", retryAt: null, lossBps: 900 } }))).toBe("the trial trade lost too much");
    expect(outcomeOf(99)).toBe("Unknown");
    expect(wait(facts({ preview: { outcome: outcomeOf(99), retryAt: null, lossBps: 0 } }))).toContain("does not know");
    expect(wait(facts({ preview: null }))).toBe("reading the test");
    expect(OUTCOMES.indexOf("Passed")).toBe(0);
  });
});

describe("a late mark", () => {
  it("is never called done or promised", () => {
    expect(markWaitLine(4)).toBe("No mark yet · 4 s since the change.");
    expect(markWaitLine(null)).toBe("No mark yet.");
  });
  it("names only what was read to be wrong", () => {
    const fine = { guardDebt: 0n, guardFunds: 1n, reflexDebt: 0n, reflexFunds: 1n };
    expect(lateReasons(fine)).toEqual([]);
    expect(lateReasons({ ...fine, guardDebt: 1n })[0]).toContain("owes the callback proxy");
    expect(lateReasons({ ...fine, guardFunds: 0n })[0]).toContain("no ETH left");
    expect(lateReasons({ ...fine, reflexDebt: 1n })[0]).toContain("owes the Reactive network");
    expect(lateReasons({ ...fine, reflexFunds: 0n })[0]).toContain("no lREACT left");
    expect(lateReasons({ ...fine, reflexDebt: null, reflexFunds: null })).toEqual([]);
    expect(lateReasons(null)[0]).toContain("could not be read");
  });
});

describe("a read that keeps failing", () => {
  const fine = { board: true, boardFailing: false, ownPools: true, ownFailing: false, pool: true, poolRead: true, poolError: null };
  it("says what failed and what to do, and nothing while a read is only slow", () => {
    expect(readingProblem(fine)).toBeNull();
    expect(readingProblem({ ...fine, poolRead: false, poolError: null })).toBeNull();
    expect(readingProblem({ ...fine, poolRead: false, poolError: new Error("execution reverted\nmore") })).toEqual({
      title: "Your pool's test could not be read (execution reverted)",
      next: "The page reads it again every 3 seconds. If this stays, reload the page.",
    });
    expect(readingProblem({ ...fine, board: false, boardFailing: true })?.title).toBe("The pools could not be read");
    // Not found yet among many pools, and the read of where they are keeps failing: say so, and do not offer a new pool.
    expect(readingProblem({ ...fine, ownPools: false })).toBeNull();
    expect(readingProblem({ ...fine, ownPools: false, ownFailing: true })).toMatchObject({ title: "Your pools could not be read from the hook's list", next: expect.stringContaining("watch fee") });
    expect(readingProblem({ ...fine, ownPools: false, ownFailing: true, board: false })).toBeNull();
  });
});

describe("the refused swap, said only as the chain showed it", () => {
  const HASH = `0x${"ab".repeat(32)}` as const;
  const finished = open(3);
  it("keeps the change it was seen at, and the hash when the swap was sent", () => {
    expect(refusalRecord(2, null)).toBe("2");
    expect(refusalRecord(2, HASH)).toBe(`2 ${HASH}`);
    // Seen through the raise (change 2): counts while the fee is high and after it went back.
    expect(refusalSeen(closedHigh, 10_000, refusalRecord(2, HASH))).toBe(true);
    expect(refusalSeen(finished, 10_000, refusalRecord(2, null))).toBe(true);
    expect(refusalHash(finished, 10_000, refusalRecord(2, HASH))).toBe(HASH);
    expect(refusalHash(finished, 10_000, refusalRecord(2, null))).toBeNull();
    // A record from an older raise is not this one's; nothing stored, or something unreadable, is no record.
    expect(refusalSeen(open(5), 10_000, refusalRecord(2, HASH))).toBe(false);
    expect(refusalHash(open(5), 10_000, refusalRecord(2, HASH))).toBeNull();
    expect(refusalSeen(finished, 10_000, null)).toBe(false);
    expect(refusalSeen(finished, 10_000, "")).toBe(false);
    expect(refusalSeen(finished, 10_000, "x 0x12")).toBe(false);
    expect(refusalHash(finished, 10_000, "2 0x12")).toBeNull();
  });
  it("says refused only when the swap's receipt reads reverted", () => {
    expect(finishedLine(true, HASH, "reverted")).toContain("refused a swap on chain");
    expect(finishedLine(true, HASH, null)).toContain("sent, not confirmed");
    expect(finishedLine(true, HASH, null)).not.toContain("refused");
    expect(finishedLine(true, HASH, "success")).toContain("let through a swap");
    expect(finishedLine(true, null, null)).toContain("refused a swap in simulation (nothing was sent)");
  });
  it("leaves the swap out when this browser has no record of it", () => {
    const line = finishedLine(false, null, null);
    expect(line).not.toMatch(/swap/);
    expect(line).toBe("It was marked when its fee jumped, stayed marked when the fee went back, and opened again only after the test passed.");
    expect(unknownWhat("refuse")).toContain("leaves no log");
    expect(unknownWhat("first-test")).toBe("Not confirmed from the chain's recent logs.");
  });
});
