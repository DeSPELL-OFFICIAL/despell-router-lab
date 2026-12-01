import type { ChatToolName, Hex, VerdictKind } from "./types";

/*
  Where the conversation is in the offers -> pay -> check -> verdict ->
  settle -> swap flow (after a refund the person says which way on: the swap,
  or the next seller and pay again), worked out from what already happened (tool answers
  and the person's signatures), never from what the model says.

  The server opens only the next tool(s) to the model. The two steps that
  need the person (paying on the payment card, signing the verdict) open no
  tool at all: the model can only talk until the card reports the signature.
*/

export type FlowEvent =
  | { type: "tool"; name: ChatToolName; ok: boolean; commitmentId?: string | null; error?: string; /** A verdict answer's kind. */ verdict?: VerdictKind }
  /** What the person typed (or pressed, which sends the same words) after a refund. */
  | { type: "choice"; choice: RefundChoice }
  | { type: "signed"; step: "payment"; commitmentId: string; flowId?: string }
  | { type: "signed"; step: "verdict"; commitmentId: string; signature: Hex };

export type Stage =
  | "start"
  | "committed"
  | "awaiting_payment"
  | "paid"
  | "compared"
  | "awaiting_verdict_signature"
  | "verdict_signed"
  | "settled"
  | "done";

export type FlowState = {
  stage: Stage;
  commitmentId: string | null;
  /** The person's verdict signature for this commitment, from the verdict card. Never from the model. */
  verdictSig: Hex | null;
  /** The last verdict signature the tools refused (bad_signature): the card offers to sign again. */
  rejectedSig: Hex | null;
  /** The tools the model may call next. */
  next: ChatToolName[];
  /** Paid, but no verdict can be made of it, and asking again gives the same: the way on is a new request. */
  noVerdict: boolean;
  /** After a signed refund: the person has not said yet whether to swap on the best route found or try another seller. */
  choose: boolean;
};

const NEXT: Record<Stage, ChatToolName[]> = {
  start: ["seller_offers"],
  committed: ["hsp_pay"],
  awaiting_payment: [],
  paid: ["verify_best_execution"],
  compared: ["verdict"],
  awaiting_verdict_signature: [],
  verdict_signed: ["settle_and_record"],
  settled: ["swap_card"],
  done: ["seller_offers"],
};

export type RefundChoice = "swap" | "next";

/** What may come before the request itself. */
const LEAD = "^\\W*(?:(?:ok|okay|yes|please|then|let['’]?s|i want to|i['’]?d like to|i would like to|can you|could you)\\W+)*";
const SWAP_WORDS = new RegExp(
  `${LEAD}(?:just\\s+)?swap\\s+(?:it\\s+)?(?:on|with|using|through|via)\\s+(?:the\\s+|that\\s+)?(?:best\\s+(?:other\\s+)?)?route\\b|${LEAD}just\\s+swap(?:\\s+(?:it|now|please))*\\W*$|^\\s*(?:찾은|최선).*경로.*스왑해`,
  "i",
);
const NEXT_WORDS = new RegExp(
  `${LEAD}(?:try|ask|use|pick|go\\s+(?:on\\s+)?(?:to|with)|move\\s+on\\s+to|buy\\s+from)\\s+(?:the\\s+|a\\s+)?(?:another|next|other|different)\\s+seller\\b|${LEAD}(?:another|next|different)\\s+seller(?:\\s+please)?\\W*$|^\\s*(?:다른|다음) 판매자(?:로|에게|한테|\\s*$)`,
  "i",
);
/** Both ways named anywhere in one message is no choice between them. */
const SWAP_NAMED = /\bswap|스왑/i;
const SELLER_NAMED = /\bsellers?\b|판매자/i;
const NOT_A_CHOICE = /\?|\b(no|not|never|don['’]?t|won['’]?t|neither|stop|cancel|why|should|or)\b|싫|말고|마세요|지 마|하지 ?마/i;

/** Which way on the person's words name, or null: a question, a refusal, both ways at once and anything else choose nothing. */
export function refundChoice(text: string): RefundChoice | null {
  if (NOT_A_CHOICE.test(text) || (SWAP_NAMED.test(text) && SELLER_NAMED.test(text))) return null;
  const swap = SWAP_WORDS.test(text);
  const next = NEXT_WORDS.test(text);
  return swap === next ? null : swap ? "swap" : "next";
}

/** Words that only ask to go on with what is open. */
const CONTINUE = /^\W*(?:(?:please|ok|okay)\W+)*(?:go on|go ahead|continue|proceed|retry|again|try again|check (?:it )?again)(?:\W+please)?\W*$/i;
export const asksToContinue = (text: string) => CONTINUE.test(text);

/** A tool answer that means "this commitment is gone" (or its signed state is no longer usable): start again from a new promise. */
const RESTART_ERRORS = new Set(["unknown_commitment", "commitment_expired", "state_expired", "state_invalid", "promise_block_stale"]);

export function flowState(events: readonly FlowEvent[]): FlowState {
  let stage: Stage = "start";
  let commitmentId: string | null = null;
  let verdictSig: Hex | null = null;
  let rejectedSig: Hex | null = null;
  let restartable = false;
  let noVerdict = false;
  // The current sale's verdict was a refund: after it is signed and settled, the person chooses the way on.
  let refunded = false;
  let choice: RefundChoice | null = null;

  for (const e of events) {
    if (e.type === "tool") {
      if (!e.ok) {
        if (e.error && RESTART_ERRORS.has(e.error)) restartable = true;
        if ((e.name === "verify_best_execution" || e.name === "verdict") && (e.error === "not_enough_candidates" || e.error === "no_best_route")) noVerdict = true;
        // The way chosen did not open: the person is asked again.
        if (e.name === "next_seller" || e.name === "swap_card") choice = null;
        // The verdict signature was refused: back to the verdict card, which can be signed again.
        if (e.name === "settle_and_record" && e.error === "bad_signature" && stage === "verdict_signed" && (!e.commitmentId || e.commitmentId === commitmentId)) {
          stage = "awaiting_verdict_signature";
          rejectedSig = verdictSig;
          verdictSig = null;
        }
        continue;
      }
      if (e.name === "seller_offers" || e.name === "next_seller") {
        if (!e.commitmentId) continue;
        refunded = false;
        choice = null;
        commitmentId = e.commitmentId;
        verdictSig = null;
        rejectedSig = null;
        restartable = false;
        noVerdict = false;
        stage = "committed";
        continue;
      }
      // Answers for an older commitment do not move this one.
      if (e.commitmentId && e.commitmentId !== commitmentId) continue;
      if (e.name === "hsp_pay" && stage === "committed") stage = "awaiting_payment";
      else if (e.name === "verify_best_execution" && stage === "paid") stage = "compared";
      else if (e.name === "verdict" && (stage === "compared" || stage === "paid")) {
        stage = "awaiting_verdict_signature";
        refunded = e.verdict === "refund";
      }
      else if (e.name === "settle_and_record" && stage === "verdict_signed") stage = "settled";
      else if (e.name === "swap_card" && stage === "settled") stage = "done";
      continue;
    }
    if (e.type === "choice") {
      if (stage === "settled" && refunded) choice = e.choice;
      continue;
    }
    if (e.commitmentId !== commitmentId) continue;
    if (e.step === "payment" && stage === "awaiting_payment") stage = "paid";
    else if (e.step === "verdict" && stage === "awaiting_verdict_signature") {
      stage = "verdict_signed";
      verdictSig = e.signature;
    }
  }

  let next = [...NEXT[stage]];
  const choose = stage === "settled" && refunded && choice === null;
  if (stage === "settled" && refunded) next = choice === "swap" ? ["swap_card"] : choice === "next" ? ["next_seller"] : [];
  if (noVerdict) next = ["seller_offers"];
  if (restartable && !next.includes("seller_offers")) next.push("seller_offers");
  return { stage, commitmentId, verdictSig, rejectedSig, next, noVerdict, choose };
}

/** One line the model reads each step, so it knows what the person sees and what is allowed. */
export function stageNote(s: FlowState): string {
  if (s.noVerdict) return "There is no verdict for the sale that was paid, and checking it again gives the same. Say what the refusal's message says and that buying takes a new request. Call seller_offers only when the person asks to buy again.";
  switch (s.stage) {
    case "start":
      return 'No offers yet. When the person asks to buy, call seller_offers. If they also ask what is simulated or real, do the same: call seller_offers first, then answer from modeWords; do not ask back whether to go on. If they ask only that, call no tool and answer exactly "The cards say what is simulated once offers are open."';
    case "committed":
      return "The sellers' offers and the pick are on screen. Call hsp_pay to open the payment card. What the route is and whether it is good is not known before the check.";
    case "awaiting_payment":
      return "The payment card is open. Do not call any tool. Ask the person to pay on the card; the card tells you when it is done.";
    case "paid":
      return "The payment is confirmed. Call verify_best_execution to check the promise at the same block.";
    case "compared":
      return "The same-block comparison is on screen. Call verdict.";
    case "awaiting_verdict_signature":
      return s.rejectedSig
        ? "The verdict signature was not accepted (not from the payer's wallet). Do not call any tool. Ask the person to sign the verdict again on the card, from the wallet that paid."
        : "The verdict card is open. Do not call any tool. Ask the person to sign the verdict on the card.";
    case "verdict_signed":
      return "The person signed the verdict. Call settle_and_record.";
    case "settled":
      if (s.choose) {
        return "The refund is signed and its settlement and HashKey Chain record are on screen. Do not call any tool. Ask the person which way on, without recommending one: swap on the best other route found in the check, or try another seller.";
      }
      return s.next[0] === "next_seller"
        ? "The person chose to try another seller. Call next_seller."
        : "Settlement and the HashKey Chain record are on screen. Call swap_card for the swap card.";
    case "done":
      return "The flow is complete. Sum up in two sentences, the verdict in its own words if they are given. If the swap card says its check failed, say its button stays off. Start a new purchase only when the person asks for one.";
  }
}
