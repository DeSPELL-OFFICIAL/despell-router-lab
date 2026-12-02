import type { Address } from "viem";
import { fmtFee } from "@/lib/swap/format";
import { firstLine } from "@/lib/swap/outcome";
import { isUnreported, type Pool } from "./board";
import { age, NARROWED } from "./status";

/*
  The pool owner's path, one thing to do at a time. Where the owner is comes
  from the chain (the pool's status, fee, what it can fill, and the change
  numbers of the hook and of PoolGuard), so a reload, another tab or another
  browser lands on the same step.

    open a pool -> add liquidity -> pass the test -> raise the fee ->
    Reactive marks it -> a swap is refused -> set the fee back (the mark
    stays) -> pass the test again
*/

export const STEPS = ["open", "liquidity", "first-test", "raise", "mark", "refuse", "restore", "retest"] as const;
export type StepId = (typeof STEPS)[number];

/** Fees the page sets: the one a pool opens with, and the one that breaks it. Hundredths of a bip. */
export const FAIR_FEE = 500;
export const HIGH_FEE = 100_000;

/** PoolTester.Outcome, in the contract's order. */
export const OUTCOMES = ["Passed", "UnknownPool", "AlreadyOpen", "OperatorOnly", "NotReported", "NotStable", "FeeTooHigh", "NoLiquidity", "LossTooHigh", "TrialFailed"] as const;
export type Outcome = (typeof OUTCOMES)[number] | "Unknown";
export const outcomeOf = (n: number): Outcome => OUTCOMES[n] ?? "Unknown";

/** What PoolTester.preview answered: the same code `reopen` runs, without reopening anything. */
export type TestPreview = {
  outcome: Outcome;
  /** For NotStable: the block time from which the quiet time is over. */
  retryAt: number | null;
  lossBps: number;
};

export type OwnerFacts = {
  account: Address | null;
  rightNetwork: boolean;
  /** Null until the board and the wallet have been read. */
  ready: boolean;
  pool: Pool | null;
  /** Whether the pool can fill the test's trial amount; null when that was not read. */
  fillsTrial: boolean | null;
  /** The highest fee the test accepts. */
  feeCap: number;
  /** The chain's clock, Unix seconds. */
  now: number;
  preview: TestPreview | null;
  /** Whether the pool has passed the test at least once; null when the history was not read. */
  passedOnce: boolean | null;
  /** The visitor saw the contract refuse a swap through this mark (or chose to skip it). */
  refusalSeen: boolean;
};

export type Now =
  | { kind: "connect" }
  | { kind: "switch" }
  | { kind: "reading" }
  | { kind: "step"; step: StepId; wait: string | null }
  /** Through the whole path: open again after a raise and a restore. */
  | { kind: "finished" };

export type StepState = "done" | "now" | "later" | "unknown";

/** How long past the change the page waits before it lists what may be wrong. */
export const MARK_LATE_SECONDS = 30;

/**
 * Why the owner's path is still reading, when a read keeps failing rather than being slow: what failed and what to do.
 * Null while nothing has failed.
 */
export function readingProblem(r: { board: boolean; boardFailing: boolean; ownPools: boolean; ownFailing: boolean; pool: boolean; poolRead: boolean; poolError: unknown }): { title: string; next: string } | null {
  if (!r.board && r.boardFailing) return { title: "The pools could not be read", next: "The page reads them again every 2 seconds. If this stays, reload the page." };
  if (r.board && !r.ownPools && r.ownFailing) {
    return { title: "Your pools could not be read from the hook's list", next: "The page reads it again every 30 seconds. Opening another pool waits for it, since that pays the watch fee again; reload the page if this stays." };
  }
  if (r.pool && !r.poolRead && r.poolError) {
    return { title: `Your pool's test could not be read (${firstLine(r.poolError)})`, next: "The page reads it again every 3 seconds. If this stays, reload the page." };
  }
  return null;
}

export function ownerNow(f: OwnerFacts): Now {
  if (!f.account) return { kind: "connect" };
  if (!f.rightNetwork) return { kind: "switch" };
  if (!f.ready) return { kind: "reading" };
  const { pool } = f;
  if (!pool) return { kind: "step", step: "open", wait: null };
  if (f.fillsTrial === null) return { kind: "reading" };
  const closed = pool.mark.status >= NARROWED;
  if (!closed) {
    if (isUnreported(pool)) return { kind: "step", step: "mark", wait: "Reactive has not written the mark yet" };
    // Opened, raised and set back are three changes: an open pool past those has been all the way round.
    return pool.change >= 3 ? { kind: "finished" } : { kind: "step", step: "raise", wait: null };
  }
  if (!f.fillsTrial) return { kind: "step", step: "liquidity", wait: null };
  if (pool.lpFee > f.feeCap) return { kind: "step", step: f.refusalSeen ? "restore" : "refuse", wait: null };
  return { kind: "step", step: pool.change <= 1 ? "first-test" : "retest", wait: testWait(f, pool) };
}

/** Why the test cannot pass right now, or null when the contract says it would. */
export function testWait(f: Pick<OwnerFacts, "preview" | "now">, pool: Pool): string | null {
  const p = f.preview;
  if (!p) return "reading the test";
  if (p.outcome === "Passed") return null;
  if (isUnreported(pool) || p.outcome === "NotReported") return "waiting for Reactive to report the newest change";
  if (p.outcome === "NotStable") return p.retryAt !== null && p.retryAt > f.now ? `quiet time: ${age(p.retryAt - f.now)} left` : "quiet time: almost over";
  return OUTCOME_TEXT[p.outcome];
}

export const OUTCOME_TEXT: Record<Outcome, string> = {
  Passed: "the test passes",
  UnknownPool: "this pool was not opened on the watched hook",
  AlreadyOpen: "the pool is already open",
  OperatorOnly: "the pool is blocked, and only PoolGuard's owner can open it",
  NotReported: "Reactive has not reported the newest change yet",
  NotStable: "the newest change is too fresh",
  FeeTooHigh: "the fee is above what the test accepts",
  NoLiquidity: "the trial trade did not fill: add liquidity",
  LossTooHigh: "the trial trade lost too much",
  TrialFailed: "the trial trade failed",
  Unknown: "the test gave an answer this page does not know",
};

/** Each step's state for the list. A step the chain cannot vouch for is "unknown", not done. */
export function stepStates(f: OwnerFacts): Record<StepId, StepState> {
  const now = ownerNow(f);
  const at = now.kind === "step" ? STEPS.indexOf(now.step) : now.kind === "finished" ? STEPS.length : -1;
  const states = {} as Record<StepId, StepState>;
  STEPS.forEach((id, i) => {
    states[id] = i < at ? "done" : i === at ? "now" : "later";
  });
  if (at > STEPS.indexOf("first-test") && f.pool && f.pool.mark.status >= NARROWED && f.passedOnce !== true) {
    // Raised before it ever passed, or the history could not be read.
    states["first-test"] = f.passedOnce === null ? "unknown" : "later";
  }
  if (at > STEPS.indexOf("refuse") && !f.refusalSeen) states.refuse = "unknown";
  return states;
}

export const STEP_TITLE: Record<StepId, string> = {
  open: "Open your pool",
  liquidity: "Add a little liquidity",
  "first-test": "Pass the test",
  raise: `Raise the fee to ${fmtFee(HIGH_FEE)}`,
  mark: "Reactive marks it",
  refuse: "Try to swap through it",
  restore: `Set the fee back to ${fmtFee(FAIR_FEE)}`,
  retest: "Pass the test again",
};

/** What each step does, in one line, before it is done. */
export const STEP_WHAT: Record<StepId, string> = {
  open: "An ETH/USDC pool with your wallet as its owner. It starts Narrowed: nothing is swapped through it yet.",
  liquidity: "A small amount of ETH, yours to take out at any time.",
  "first-test": "A trial trade inside one transaction. If it passes, PoolGuard opens the pool. Anyone may send it.",
  raise: "A change a trader would want to know about before signing.",
  mark: "The hook's event is seen on Reactive Lasna, and a callback writes the mark on Base Sepolia. You do nothing.",
  refuse: "GuardedSwap reads the mark inside the transaction, so the swap cannot go through.",
  restore: "Going back is also a change. Marks only tighten, so the pool stays Narrowed.",
  retest: "After a quiet time, the same test opens it again.",
};

/** The line under a step the chain cannot vouch for. */
export function unknownWhat(id: StepId): string {
  // The refused swap reverts, and a reverted transaction leaves no log: only the browser that sent it knows its hash.
  return id === "refuse" ? "Not on record in this browser: a refused swap leaves no log on the chain." : "Not confirmed from the chain's recent logs.";
}

/** The line under a waiting mark: how long it has been. Never a promise. */
export function markWaitLine(secondsSinceChange: number | null): string {
  if (secondsSinceChange === null) return "No mark yet.";
  return `No mark yet · ${age(secondsSinceChange)} since the change.`;
}

/** The watch's funds, as WatchTank.health and Lasna balances give them; null: not read. */
export type WatchHealth = { guardDebt: bigint; guardFunds: bigint; reflexDebt: bigint | null; reflexFunds: bigint | null };

/**
 * What a late mark may be waiting for, from what can be read. Empty when nothing read is wrong: then the page says the
 * network has not answered, not why.
 */
export function lateReasons(h: WatchHealth | null): string[] {
  if (!h) return ["The watch's balances could not be read."];
  const out: string[] = [];
  if (h.guardDebt > 0n) out.push("PoolGuard owes the callback proxy, so no mark is delivered until that is paid.");
  else if (h.guardFunds === 0n) out.push("PoolGuard has no ETH left to pay for a callback.");
  if (h.reflexDebt !== null && h.reflexDebt > 0n) out.push("PoolReflex owes the Reactive network, so it does not run until that is paid. It pays it from the next lREACT the watch's faucet sends it, or anyone can call coverDebt() on it on Lasna.");
  else if (h.reflexFunds === 0n) out.push("PoolReflex has no lREACT left to run on.");
  return out;
}
