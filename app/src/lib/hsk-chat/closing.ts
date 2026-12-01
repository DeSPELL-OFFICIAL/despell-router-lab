import { refusalText } from "./refusals";
import type { OffersCard, ToolAnswer, VerdictCard } from "./types";
import { verdictWords } from "./verdict-words";

/*
  How an answer after the verdict's signature ends: in our words, made from the
  tools' answers. The server runs those tools itself (answer.ts); no model is
  asked. They say what has not happened: at this point the person has sent
  nothing from these cards.
*/

export type Result = { name: string; output: ToolAnswer };

const SETTLE: Record<string, string> = {
  simulated: "Nothing was settled: the payment is simulated.",
  not_deployed: "Nothing was settled: the settlement contract is not deployed.",
  unknown: "Nothing is settled yet: the settlement contract could not be read just now.",
  ready: "Nothing is settled yet: the settlement is ready for you to send.",
};
const RECORD: Record<string, string> = {
  ready: "Nothing is recorded on HashKey Chain yet: the record is ready for you to send from its card.",
  waiting_settlement: "Nothing is recorded on HashKey Chain yet: the record waits for the settlement.",
  unknown: "Nothing is recorded on HashKey Chain yet: the record contract could not be read just now.",
  not_deployed: "Nothing is recorded on HashKey Chain: the record contract is not deployed.",
};

export const refusal = (r: Result) => refusalText(r.name, r.output).slice(0, 480);

/** Null when none of the closing tools ran in this answer. */
export function closingText(results: readonly Result[], verdict: VerdictCard | null, offers: OffersCard | null): string | null {
  const settle = results.findLast((r) => r.name === "settle_and_record");
  const swap = results.findLast((r) => r.name === "swap_card");
  if (!settle && !swap) return null;
  if (settle && !settle.output.ok) return refusal(settle);
  const out: string[] = [];
  if (settle) out.push("You signed the verdict.");
  out.push((verdict && verdictWords(verdict)) ?? "Its values are on its card.");
  if (settle) {
    // Said only in the answer that made this card: what the person sends later is not known here.
    const card = (settle.output as { card: { settle?: { status?: string }; record?: { status?: string } } }).card;
    const s = Object.hasOwn(SETTLE, card.settle?.status ?? "") ? SETTLE[card.settle!.status!] : null;
    const r = Object.hasOwn(RECORD, card.record?.status ?? "") ? RECORD[card.record!.status!] : null;
    if (s && r) out.push(s, r);
    else out.push("Nothing is settled or recorded by this card alone.");
  }
  if (swap) {
    const passed = swap.output.ok && (swap.output.card as { simulation?: { status?: string } }).simulation?.status === "passed";
    out.push(!swap.output.ok ? refusal(swap) : passed ? "The swap card is open: nothing is swapped until you sign it in your wallet." : "The swap card is open, but its simulation did not pass, so its button stays off.");
  } else if (verdict?.verdict === "refund") {
    out.push(
      offers?.offers.some((o) => o.status === "open")
        ? "Which way on: swap on the best other route found in the check, or try another seller?"
        : "No other seller is left: you can swap on the best other route found in the check.",
    );
  }
  return out.join(" ");
}

/** The closing tools are done: the model is not asked for another step. */
export function isClosed(last: readonly Result[], choose: boolean): boolean {
  if (last.some((r) => r.name === "swap_card")) return true;
  const settle = last.find((r) => r.name === "settle_and_record");
  return Boolean(settle) && (!settle!.output.ok || choose);
}
