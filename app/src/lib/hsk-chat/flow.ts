import type { ChatToolName, Hex, VerdictKind } from "./types";

/*
  Where the conversation is in the offers -> pay -> check -> verdict ->
  settle -> swap flow (after a refund: the next seller, then pay again), worked out from what already happened (tool answers
  and the person's signatures), never from what the model says.

  The server opens only the next tool(s) to the model. The two steps that
  need the person (paying on the payment card, signing the verdict) open no
  tool at all: the model can only talk until the card reports the signature.
*/

export type FlowEvent =
  | { type: "tool"; name: ChatToolName; ok: boolean; commitmentId?: string | null; error?: string; /** A verdict answer's kind. */ verdict?: VerdictKind }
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

/** The next seller cannot be asked at all: go on to the swap. */
const NO_NEXT_SELLER = new Set(["no_more_sellers", "seller_not_refunded"]);

/** A tool answer that means "this commitment is gone" (or its signed state is no longer usable): start again from a new promise. */
const RESTART_ERRORS = new Set(["unknown_commitment", "commitment_expired", "state_expired", "state_invalid"]);

export function flowState(events: readonly FlowEvent[]): FlowState {
  let stage: Stage = "start";
  let commitmentId: string | null = null;
  let verdictSig: Hex | null = null;
  let rejectedSig: Hex | null = null;
  let restartable = false;
  // The current sale's verdict was a refund: after it is signed and settled, the next seller is asked.
  let refunded = false;
  let nextFailed: "none" | "retry" | "over" = "none";

  for (const e of events) {
    if (e.type === "tool") {
      if (!e.ok) {
        if (e.error && RESTART_ERRORS.has(e.error)) restartable = true;
        if (e.name === "next_seller" && stage === "settled") nextFailed = NO_NEXT_SELLER.has(e.error ?? "") ? "over" : "retry";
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
        nextFailed = "none";
        commitmentId = e.commitmentId;
        verdictSig = null;
        rejectedSig = null;
        restartable = false;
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
    if (e.commitmentId !== commitmentId) continue;
    if (e.step === "payment" && stage === "awaiting_payment") stage = "paid";
    else if (e.step === "verdict" && stage === "awaiting_verdict_signature") {
      stage = "verdict_signed";
      verdictSig = e.signature;
    }
  }

  let next = [...NEXT[stage]];
  if (stage === "settled" && refunded) next = nextFailed === "none" ? ["next_seller"] : nextFailed === "retry" ? ["next_seller", "swap_card"] : ["swap_card"];
  if (restartable && !next.includes("seller_offers")) next.push("seller_offers");
  return { stage, commitmentId, verdictSig, rejectedSig, next };
}

/** One line the model reads each step, so it knows what the person sees and what is allowed. */
export function stageNote(s: FlowState): string {
  switch (s.stage) {
    case "start":
      return "No offers yet. When the person asks to buy, call seller_offers.";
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
      return s.next[0] === "next_seller"
        ? "The refund is signed and its settlement and HashKey Chain record are on screen. Call next_seller to go on to the next seller."
        : "Settlement and the HashKey Chain record are on screen. Call swap_card for the swap card.";
    case "done":
      return "The flow is complete. Sum up in two sentences. If the swap card says its check failed, say its button stays off. Start a new purchase only when the person asks for one.";
  }
}
