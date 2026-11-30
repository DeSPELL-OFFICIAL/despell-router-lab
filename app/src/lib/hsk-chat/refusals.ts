import type { ToolAnswer } from "./types";

/*
  What a refused step says, the same words to the person and to the model. The
  seller's side can refuse before the fee is paid because an offer could not be
  checked honestly (too few quotes, or more than can be carried); whether
  anything was paid depends on the step, never on the error alone.
*/

const UNCHECKABLE = new Set(["not_enough_candidates", "no_vendor_quotes", "commitment_too_large"]);

export function refusalText(tool: string, answer: ToolAnswer): string {
  if (answer.ok) return "";
  if (UNCHECKABLE.has(answer.error)) {
    if (tool === "seller_offers") return "There are not enough quotes right now to check an offer honestly, so there is no offer. Nothing was paid. Try again in a minute.";
    if (tool === "next_seller") return "There are not enough quotes right now to check another seller's offer honestly, so there is no offer. Nothing more was paid.";
  }
  if (answer.error === "simulation_unavailable" && (tool === "verify_best_execution" || tool === "verdict")) {
    return (
      "The routes could not be simulated just now, so nothing is decided. Ask to check again: the same routes are measured at the same block, and the answer does not change. " +
      "If they cannot be measured before the promise expires, there is no verdict: a fee in the escrow waits for its one-day window, after which anyone can have it returned to you. A simulated fee never moved."
    );
  }
  // A paid sale that cannot be compared: the tools' own words, which say what becomes of the fee.
  return answer.message;
}
