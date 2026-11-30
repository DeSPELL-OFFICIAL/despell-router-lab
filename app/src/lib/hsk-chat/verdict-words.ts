import type { VerdictCard } from "./types";

/*
  The words for a verdict, made only from the tool's values: which verdict, how
  the fee should split, and, as a sentence of its own, whether the promise was
  kept. They say "should": the verdict decides the fee, and at this point
  nothing has moved. The model uses them word for word and adds no reason.
*/

/** Basis points as percent, without rounding: 8400 is 84, 1 is 0.01. */
const percent = (bps: number) => String(bps / 100);

/** Null when the values do not go together: then nothing is said for the verdict. */
export function verdictWords(card: VerdictCard): string | null {
  const share = card.sellerShareBps;
  const hsp = card.mode?.hsp;
  if (typeof card.promiseKept !== "boolean" || !Number.isInteger(share) || (hsp !== "simulated" && hsp !== "live")) return null;
  let split: string;
  if (card.verdict === "buy" && share === 10_000 && card.promiseKept) split = "the seller should get the whole fee";
  else if (card.verdict === "partial" && share > 0 && share < 10_000 && card.promiseKept) split = `the seller should get ${percent(share)}% of the fee and ${percent(10_000 - share)}% should come back to you`;
  else if (card.verdict === "refund" && share === 0) split = "the whole fee should come back to you";
  else return null;
  const simulated = hsp === "simulated" ? " (simulated, so no fee moves)" : "";
  return `The verdict is ${card.verdict}: ${split}${simulated}. The promise was ${card.promiseKept ? "kept" : "broken"}.`;
}
