import type { TransactionReceipt } from "viem";
import { firstLine, isUserRejection, type CardUpdate } from "@/lib/swap/outcome";
import { fmtUnits, short } from "@/lib/swap/format";
import type { Rechecked, SignResult } from "@/lib/swap/sign-loop";
import type { BuyPlan } from "./plan";
import { receivedFromReceipt } from "./simulate";

/*
  What the buy card does after a signing run or a [Check again], the same
  rules as the swap cards (lib/swap/outcome.ts): a sent transaction whose
  receipt cannot be read keeps the plan frozen; a stop or a decline releases
  it, and the button stays off until a plan simulated after that is on
  screen. Pure, so the hook's wiring is tested here.
*/

const RELOAD = "Check the transaction on the explorer, then reload the page before signing again.";

/** The approval among the first `confirmed` transactions, as the line the card shows when signing stops after it. */
export function stillApproved(plan: BuyPlan, confirmed: number): string {
  const approved = plan.steps.slice(0, confirmed).some((s) => s.kind === "approve");
  if (!approved) return "";
  return ` Still approved: LI.FI's Diamond ${short(plan.spender)} may spend ${fmtUnits(plan.amountIn, plan.usdcDecimals, 6)} USDC. The next quote uses it.`;
}

export function afterBuySigning(plan: BuyPlan, result: SignResult, nowMs: number, received: (receipt: TransactionReceipt) => bigint | null = (r) => receivedFromReceipt(plan, r)): CardUpdate {
  const total = plan.steps.length;
  switch (result.kind) {
    case "done":
      return { phase: { kind: "done", hash: result.hash, received: received(result.receipt), block: result.receipt.blockNumber }, frozen: "keep", notice: null };
    case "reverted":
      return {
        phase: { kind: "failed", hash: result.hash, reason: `transaction ${result.step + 1} of ${total} reverted on chain` },
        frozen: "keep",
        notice: stillApproved(plan, result.step).trim() || null,
      };
    case "unconfirmed":
      return {
        phase: { kind: "unconfirmed", step: result.step, total, hash: result.hash, nonce: result.nonce },
        frozen: "keep",
        notice: `Transaction ${result.step + 1} of ${total} was sent, but its receipt could not be read (${firstLine(result.error)}). Check it before signing anything else.`,
      };
    case "stopped":
      return {
        phase: { kind: "blocked", reason: result.reason, at: nowMs },
        frozen: "release",
        notice: `Stopped before signing transaction ${result.step + 1}: ${result.reason}.${stillApproved(plan, result.step)} Nothing else was sent.`,
      };
    case "error": {
      const declined = isUserRejection(result.error);
      return {
        phase: { kind: "blocked", reason: declined ? "declined in your wallet" : "the wallet did not send it", at: nowMs },
        frozen: "release",
        notice:
          (declined ? "Declined in your wallet." : `Not sent: ${firstLine(result.error)}.`) +
          (result.step === 0 ? " Nothing was sent." : `${stillApproved(plan, result.step)} The swap was not sent.`),
      };
    }
  }
}

/** After [Check again] on transaction `step`. */
export function afterBuyRecheck(plan: BuyPlan, step: number, r: Rechecked, nowMs: number, received?: (receipt: TransactionReceipt) => bigint | null): CardUpdate {
  const total = plan.steps.length;
  switch (r.kind) {
    case "pending":
      return {
        phase: null,
        frozen: "keep",
        notice: `Still not confirmed (${r.reason}). Check again in a moment, or check it on the explorer and reload the page; nothing new can be signed until then.`,
      };
    case "released":
      // No `at`: off until reload. A sped-up copy of this very swap may have used the nonce.
      return { phase: { kind: "blocked", reason: r.reason }, frozen: "release", notice: `Released: ${r.reason}.${stillApproved(plan, step)} ${RELOAD}` };
    case "stopped":
      return afterBuySigning(plan, { kind: "stopped", step, reason: r.reason }, nowMs, received);
    case "reverted":
      return afterBuySigning(plan, { kind: "reverted", step, hash: r.hash }, nowMs, received);
    case "confirmed":
      if (plan.steps[step].kind === "swap") return afterBuySigning(plan, { kind: "done", step, hash: r.hash, receipt: r.receipt }, nowMs, received);
      return {
        phase: { kind: "blocked", reason: `transaction ${step + 1} of ${total} confirmed; get a new quote for the rest`, at: nowMs },
        frozen: "release",
        notice: `Transaction ${step + 1} of ${total} is confirmed.${stillApproved(plan, step + 1)} Nothing else was sent.`,
      };
  }
}
