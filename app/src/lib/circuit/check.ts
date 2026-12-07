import { unreadFields } from "@despell-lab/xlayer/src/patrol/card.ts";
import { platformHold, type HoldReason } from "@despell-lab/xlayer/src/patrol/live.ts";
import type { Judgment } from "@despell-lab/xlayer/src/rule.ts";
import type { ContestGate } from "@/lib/swap/view";
import type { CircuitDeployment } from "./circuit";
import type { LiveReading } from "./live-judgment";
import type { CircuitProblem } from "./xlayer-eval";

/*
  The card's gate from the live judgment of its pool (live-judgment.ts): the
  pool read on X Layer now, its 27 pins judged by the rule here and by the
  circuit taped out on X Layer.

  The card is signed only when all of these hold:
    - X Layer was read (pool, round trips and the circuit's answer);
    - the circuit is the committed netlist and answered with a judgment;
    - the circuit's judgment is the rule's;
    - that judgment neither closes the pool's lane nor blocks its next stage;
    - every live field was read and all three round trips were measured
      (`platformHold`: the rule lets those through as stale or unchanged).
  While the pool is being judged the card is pending. Not reaching X Layer
  holds the card: with no judgment there is nothing to sign against (this
  replaces DES-704's "not reached is not held" for the server sample).
*/

export type CircuitCheck =
  | { kind: "checking"; deployment: CircuitDeployment }
  /** X Layer was not read: the pool, the round trips or the circuit. Held. */
  | { kind: "unreachable"; deployment: CircuitDeployment; reason: string }
  /** The pool was read, and X Layer answered that the circuit is not there or not this one, or not with a judgment. Held. */
  | { kind: "refused"; deployment: CircuitDeployment; reading: LiveReading; problem: CircuitProblem; reason: string }
  /** The circuit's judgment is not the rule's on the same pins. Held. */
  | { kind: "differs"; deployment: CircuitDeployment; reading: LiveReading; circuit: Judgment; block: bigint }
  /** The circuit and the rule agree; `hold` says why the platform still holds the trade, or null to let it go on. */
  | { kind: "same"; deployment: CircuitDeployment; reading: LiveReading; circuit: Judgment; block: bigint; hold: HoldReason | null };

export function sameJudgment(a: Judgment, b: Judgment): boolean {
  return a.stage === b.stage && a.lane === b.lane;
}

/** The check for one finished live reading. */
export function checkFromReading(deployment: CircuitDeployment, reading: LiveReading): CircuitCheck {
  const { circuit, step } = reading;
  if (circuit.kind === "refused") return { kind: "refused", deployment, reading, problem: circuit.problem, reason: circuit.reason };
  if (!sameJudgment(step.judgment, circuit.judgment)) return { kind: "differs", deployment, reading, circuit: circuit.judgment, block: circuit.block };
  return { kind: "same", deployment, reading, circuit: circuit.judgment, block: circuit.block, hold: platformHold(step, circuit.judgment) };
}

export type QueryState = {
  rejudging: boolean;
  /** The last finished live reading. */
  data: LiveReading | undefined;
  dataUpdatedAt: number;
  /** The last failure to read X Layer, if any. */
  failure: string | null;
  failureUpdatedAt: number;
};

/** A failure to read X Layer, and when it happened (ms). */
export type ReadFailure = { reason: string; at: number };

/**
 * Whether the card's line offers [Re-judge]: while the card holds and is not signing. A held card cannot be signed, so
 * without it a failed re-judge right before a transaction would hold the card until the page is reloaded. Never
 * while signing: a re-judge turns the gate to pending, which would stop a swap between its two transactions.
 */
export function rejudgeOffered(check: CircuitCheck, signing: boolean): boolean {
  return !signing && circuitGate(check).state === "hold";
}

/** The newest of some read failures (the query's own, the last re-judge right before a transaction), or null. */
export function newestFailure(...failures: (ReadFailure | null)[]): ReadFailure | null {
  return failures.reduce<ReadFailure | null>((newest, f) => (f !== null && (newest === null || f.at > newest.at) ? f : newest), null);
}

/**
 * The check from the query that reads the pool. The newest outcome counts: a failure after a reading is
 * "unreachable" (held), never the older reading. `rejudgeFailed` marks a failure that came after an earlier reading.
 */
export function checkFromQuery(deployment: CircuitDeployment, q: QueryState): { check: CircuitCheck; rejudgeFailed: boolean } {
  if (q.rejudging || (!q.data && !q.failure)) return { check: { kind: "checking", deployment }, rejudgeFailed: false };
  const failedLast = q.failure !== null && (!q.data || q.failureUpdatedAt >= q.dataUpdatedAt);
  if (!failedLast) return { check: checkFromReading(deployment, q.data!), rejudgeFailed: false };
  return { check: { kind: "unreachable", deployment, reason: q.failure! }, rejudgeFailed: q.data !== undefined };
}

export const MISMATCH_TITLE = "The circuit's judgment differs from the rule's";
export const UNREACHABLE_TITLE = "X Layer not reached: the pool is not judged";
export const REFUSED_TITLE: Record<CircuitProblem, string> = {
  "not-found": "Circuit not found on X Layer",
  "wrong-circuit": "The circuit on X Layer is not this netlist",
  "not-a-judgment": "The circuit's answer is not a judgment",
};
export const HOLD_TITLE: Record<HoldReason, string> = {
  lane_closed: "The circuit closed this pool's lane",
  next_stage_blocked: "The circuit blocks this pool",
  not_read: "Part of the pool could not be read",
  round_trip_unmeasured: "The pool's round trip could not be measured",
};
const REFUSED_STATUS: Record<CircuitProblem, string> = { "not-found": "not found", "wrong-circuit": "wrong circuit", "not-a-judgment": "not a judgment" };
const HOLD_STATUS: Record<HoldReason, string> = {
  lane_closed: "lane closed",
  next_stage_blocked: "blocked",
  not_read: "not fully read",
  round_trip_unmeasured: "round trip not measured",
};

export const show = (j: Judgment) => `${j.stage}, ${j.lane} lane`;

/** What the platform's hold rests on, in one line for the card. */
export function holdItems(reason: HoldReason, reading: LiveReading): string {
  const { step } = reading;
  switch (reason) {
    case "lane_closed":
    case "next_stage_blocked": {
      const why = [...(step.input.operatorBlocked ? ["operator block"] : []), ...step.changes.map((c) => c.kind)];
      return `· ${show(step.judgment)} · ${why.length > 0 ? why.join(", ") : `stage ${step.input.stage ?? "?"}`}`;
    }
    case "not_read":
      return `· unread: ${unreadFields(step.live).join(", ")}`;
    case "round_trip_unmeasured":
      return `· ${step.probes.length === 0 ? "no round trip for this pool" : step.probes.map((p) => `${p.size} ${p.status}`).join(", ")}`;
  }
}

/** The card's gate for this check. Only a reading whose judgment lets the trade go on leaves it open. */
export function circuitGate(check: CircuitCheck): ContestGate {
  switch (check.kind) {
    case "checking":
      return { state: "pending", label: "the live pool judgment" };
    case "unreachable":
      return { state: "hold", title: UNREACHABLE_TITLE, items: `· ${check.reason}` };
    case "refused":
      return { state: "hold", title: REFUSED_TITLE[check.problem], items: `· ${check.reason}` };
    case "differs":
      return { state: "hold", title: MISMATCH_TITLE, items: `· rule: ${show(check.reading.step.judgment)} · circuit: ${show(check.circuit)}` };
    case "same":
      return check.hold === null ? { state: "ok" } : { state: "hold", title: HOLD_TITLE[check.hold], items: holdItems(check.hold, check.reading) };
  }
}

export type CircuitLine = { circuit: string; status: string; tone: "ok" | "stop" | "plain" };

/** Where the judgment comes from, on the card itself so a cropped screenshot still shows it. */
export function liveMark(check: CircuitCheck): string | null {
  return check.kind === "checking" || check.kind === "unreachable" ? null : `live · X Layer block ${check.reading.step.block}`;
}

/** The one line the card's check box shows. */
export function circuitLine(check: CircuitCheck): CircuitLine {
  const circuit = `Pool judgment circuit #${check.deployment.circuitId}`;
  switch (check.kind) {
    case "checking":
      return { circuit, status: "judging the pool", tone: "plain" };
    case "unreachable":
      return { circuit, status: "X Layer not reached", tone: "stop" };
    case "refused":
      return { circuit, status: REFUSED_STATUS[check.problem], tone: "stop" };
    case "differs":
      return { circuit, status: "differs from the rule", tone: "stop" };
    case "same":
      return check.hold === null ? { circuit, status: show(check.circuit), tone: "ok" } : { circuit, status: `holds: ${HOLD_STATUS[check.hold]}`, tone: "stop" };
  }
}
