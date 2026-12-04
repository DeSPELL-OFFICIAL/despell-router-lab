import type { Hex, TransactionReceipt } from "viem";
import { fmtUsdc } from "@/lib/swap/format";
import { firstLine } from "@/lib/swap/outcome";
import type { Rechecked, SigningPlan, SignResult } from "@/lib/swap/sign-loop";
import type { Prepared } from "./card";
import type { Plan } from "./plan";
import { problemOf, type Problem } from "./problems";
import { refusedByGuard } from "./simulate";

/*
  What a card does after a signing run or a [Check again]: its next phase,
  whether the plan it showed is kept on screen (nothing new can be signed
  meanwhile) or released, and what to say. Pure.

  The signing itself is the lab's loop (lib/swap/sign-loop): simulate again
  before each transaction, stop on a failed check, and keep "sent but not
  confirmed" apart from "reverted".
*/

export type RunPhase =
  | { kind: "idle" }
  | { kind: "signing"; step: number; total: number; waiting: "simulating" | "wallet" | "chain" }
  /** Off until a plan simulated after `at` is on screen; without `at`, until the page is reloaded. */
  | { kind: "blocked"; problem: Problem; at?: number }
  /** The wallet returned a hash but no receipt could be read. Nothing new may be signed. */
  | { kind: "unconfirmed"; step: number; total: number; hash: Hex; nonce: number | null }
  | { kind: "reverted"; step: number; total: number; hash: Hex }
  | { kind: "done"; hash: Hex; receipt: TransactionReceipt };

export type RunUpdate = {
  /** Null keeps the phase. */
  phase: RunPhase | null;
  frozen: "keep" | "release";
  note: string | null;
};

/** The plan as the signing loop takes it: the last transaction is the one the others are for. */
export function asSigningPlan(plan: Plan): SigningPlan {
  return { deadline: plan.deadline, steps: plan.steps.map(({ kind, tx }) => ({ kind: kind === "act" ? "swap" : "approve", tx })) };
}

/** The phase on screen: a block holds until a plan has been simulated after it. */
export const phaseNow = (phase: RunPhase, preparedAt: number): RunPhase => (phase.kind === "blocked" && phase.at !== undefined && preparedAt > phase.at ? { kind: "idle" } : phase);

export const isBusy = (phase: RunPhase) => phase.kind === "signing" || phase.kind === "unconfirmed";

/** What the first `confirmed` transactions left in place. */
export function stillApproved(plan: Plan, confirmed: number): string | null {
  if (confirmed < 1 || plan.facts.action !== "swap" || plan.steps[0].kind !== "approve") return null;
  return `GuardedSwap may still take ${fmtUsdc(plan.facts.amountIn)} USDC from this wallet, for this swap's amount only. The next quote uses it.`;
}

const join = (...parts: (string | null)[]) => parts.filter(Boolean).join(" ") || null;

/** How a signed run ended, for a page that hosts a card (a chat, say): the signed step's hash, and whether it went through. */
export type RunOutcome = { kind: "done" | "reverted"; hash: Hex };

/** The outcome a phase settles on; null while nothing has ended (idle, signing, blocked, sent but not confirmed). */
export function outcomeOf(phase: RunPhase | null): RunOutcome | null {
  return phase?.kind === "done" || phase?.kind === "reverted" ? { kind: phase.kind, hash: phase.hash } : null;
}

export function afterRun(plan: Plan, result: SignResult, nowMs: number): RunUpdate {
  const total = plan.steps.length;
  switch (result.kind) {
    case "done":
      return { phase: { kind: "done", hash: result.hash, receipt: result.receipt }, frozen: "keep", note: null };
    case "reverted":
      return { phase: { kind: "reverted", step: result.step, total, hash: result.hash }, frozen: "keep", note: stillApproved(plan, result.step) };
    case "unconfirmed":
      // Kept: the transaction may be on chain, and a new plan would offer to sign it again.
      return {
        phase: { kind: "unconfirmed", step: result.step, total, hash: result.hash, nonce: result.nonce },
        frozen: "keep",
        note: `Sent, but its receipt could not be read (${firstLine(result.error)}). Check again before signing anything else.`,
      };
    case "stopped":
      return {
        phase: { kind: "blocked", problem: { kind: "other", title: `Stopped before your wallet: ${result.reason}`, next: "Nothing was sent by this step." }, at: nowMs },
        frozen: "release",
        note: stillApproved(plan, result.step),
      };
    case "error":
      return afterError(problemOf(result.error, "signing"), nowMs, stillApproved(plan, result.step));
  }
}

/**
 * After the wallet or the node refused to send. A declined signature needs nothing but another press, so the card is
 * ready again at once and says so until the next one; any other problem holds the card until a fresh simulation.
 */
export function afterError(problem: Problem, nowMs: number, approved: string | null = null): RunUpdate {
  if (problem.kind === "declined") return { phase: { kind: "idle" }, frozen: "release", note: join(`${problem.title}.`, problem.next, approved) };
  return { phase: { kind: "blocked", problem, at: nowMs }, frozen: "release", note: approved };
}

/** After [Check again] on transaction `step`. */
export function afterCheck(plan: Plan, step: number, r: Rechecked, nowMs: number): RunUpdate {
  switch (r.kind) {
    case "pending":
      return { phase: null, frozen: "keep", note: `Still not confirmed (${r.reason}). Check again in a moment; nothing new can be signed until then.` };
    case "released":
      // No `at`: off until the page is reloaded. A sped-up copy of this transaction may be the one that used the nonce.
      return {
        phase: { kind: "blocked", problem: { kind: "other", title: "This transaction will not confirm", next: "Check your wallet's activity, then reload the page before signing again." } },
        frozen: "release",
        note: join(`${r.reason}.`, stillApproved(plan, step)),
      };
    case "stopped":
      return afterRun(plan, { kind: "stopped", step, reason: r.reason }, nowMs);
    case "reverted":
      return afterRun(plan, { kind: "reverted", step, hash: r.hash }, nowMs);
    case "confirmed":
      if (plan.steps[step].kind === "act") return afterRun(plan, { kind: "done", step, hash: r.hash, receipt: r.receipt }, nowMs);
      return {
        phase: { kind: "blocked", problem: { kind: "other", title: "The approval is confirmed", next: "The swap is being prepared again." }, at: nowMs },
        frozen: "release",
        note: stillApproved(plan, step + 1),
      };
  }
}

/**
 * Whether a swap the simulation refused may be sent anyway, for the chain to refuse it: only one simulated for this very
 * plan, refused by GuardedSwap itself (its pool's mark or an unreported change), and not one shown before the latest inputs.
 */
export function canSendRefused(prepared: Prepared, stale: boolean): boolean {
  return !stale && prepared.sim.planId === prepared.plan.id && refusedByGuard(prepared.sim);
}
