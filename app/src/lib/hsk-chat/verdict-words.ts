import { NOISE_BAND_BPS } from "./checks";
import type { VerdictCard } from "./types";

/*
  The words for a verdict, made only from the tool's values: which verdict and
  how the fee should split, how the route ranked, and whether the promise was
  kept, each a sentence of its own. They say "should": the verdict decides the
  fee, and at this point nothing has moved. A route is called the best only
  when it gave the most. They are used word for word, with no reason added.
*/

/** Basis points as percent, without rounding: 8400 is 84, 1 is 0.01. */
const percent = (bps: number) => String(bps / 100);

const isBps = (v: unknown): v is number => Number.isInteger(v) && (v as number) <= 0 && (v as number) >= -10_000;

/** How the sold route ranked, or null when the values are not the verdict's. */
function rankWords(card: VerdictCard): string | null {
  const c = card.comparison;
  const tolerance = c?.toleranceBps;
  const sold = c?.sold;
  if (!sold || !Number.isInteger(tolerance) || tolerance < 0 || tolerance > 10_000) return null;
  if (!card.promiseKept) {
    // A broken promise is a refund however the route ranked: the rank is only said, not weighed.
    if (sold.diffBps === null) return sold.verdict === "reverted" ? "The route reverted at that block." : null;
    if (!isBps(sold.diffBps)) return null;
    return sold.diffBps === 0 ? "The route was the best of those checked." : `The route was ${-sold.diffBps} bps short of the best of those checked.`;
  }
  const judged = sold.judgedDiffBps;
  // The allowances only ever take from a shortfall.
  if (!isBps(sold.diffBps) || !isBps(judged) || judged < sold.diffBps) return null;
  const rank = judged >= -NOISE_BAND_BPS ? "buy" : judged >= -tolerance ? "partial" : "refund";
  if (rank !== card.verdict) return null;
  if (sold.diffBps === 0) return "The route was the best of those checked.";
  const short = `The route was ${-sold.diffBps} bps short of the best of those checked`;
  if (rank === "buy") return `${short}, inside what is allowed.`;
  const counted = judged === sold.diffBps ? "," : `; ${-judged} bps of that count,`;
  return `${short}${counted} ${rank === "partial" ? "inside" : "more than"} the promised ${tolerance} bps.`;
}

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
  const rank = rankWords(card);
  if (!rank) return null;
  const simulated = hsp === "simulated" ? " (simulated, so no fee moves)" : "";
  return `The verdict is ${card.verdict}: ${split}${simulated}. ${rank} The promise was ${card.promiseKept ? "kept" : "broken"}.`;
}
