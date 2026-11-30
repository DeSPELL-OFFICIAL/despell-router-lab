/*
  Ranking routes measured at the same block. Pure: it takes what each route
  delivered and returns the best route and each route's shortfall.

  - The only basis is the buy token received, in base units. Gas is shown next
    to it, never ranked.
  - Best: the route that received the most among those that did not revert.
    On a tie the preferred route (the sold one) is best, so a seller who matched
    the best is never recorded as beaten by another route with the same output.
  - diffBps = -ceil((bestOut - out) * 10000 / bestOut), capped at -10000.
    Rounding up means any shortfall at all is at least -1: "0 > diffBps" is
    exactly "received less than the best".
  - Verdict: 0 is best; down to -toleranceBps is within_tolerance; below that,
    worse; a reverted route has no bps and the verdict reverted.
  - If every route that ran received nothing, there is no best: no bps, worse.
*/

export type RouteVerdict = "best" | "within_tolerance" | "worse" | "reverted";

export type Outcome = { readonly kind: "ok"; readonly out: bigint } | { readonly kind: "reverted" };

export type Judgement = { readonly verdict: RouteVerdict; readonly diffBps: number | null };

export type Comparison = {
  readonly bestIndex: number | null;
  readonly bestOut: bigint;
  readonly judgements: readonly Judgement[];
};

export function shortfallBps(out: bigint, bestOut: bigint): number | null {
  if (bestOut <= 0n) return null;
  if (out >= bestOut) return 0;
  const bps = ((bestOut - out) * 10_000n + bestOut - 1n) / bestOut;
  return -Number(bps > 10_000n ? 10_000n : bps);
}

export function verdictFor(diffBps: number, toleranceBps: number): RouteVerdict {
  if (diffBps === 0) return "best";
  return diffBps >= -toleranceBps ? "within_tolerance" : "worse";
}

export function compareRoutes(outcomes: readonly Outcome[], toleranceBps: number, preferIndex?: number): Comparison {
  let bestIndex: number | null = null;
  let bestOut = 0n;
  outcomes.forEach((outcome, index) => {
    if (outcome.kind === "ok" && outcome.out > bestOut) {
      bestOut = outcome.out;
      bestIndex = index;
    }
  });
  if (bestIndex !== null && preferIndex !== undefined) {
    const preferred = outcomes[preferIndex];
    if (preferred?.kind === "ok" && preferred.out === bestOut) bestIndex = preferIndex;
  }
  const judgements = outcomes.map((outcome): Judgement => {
    if (outcome.kind === "reverted") return { verdict: "reverted", diffBps: null };
    const diffBps = shortfallBps(outcome.out, bestOut);
    if (diffBps === null) return { verdict: "worse", diffBps: null };
    return { verdict: verdictFor(diffBps, toleranceBps), diffBps };
  });
  return { bestIndex, bestOut, judgements };
}
