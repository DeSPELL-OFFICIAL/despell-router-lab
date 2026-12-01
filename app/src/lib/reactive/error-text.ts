import { fmtEth, fmtFee } from "@/lib/swap/format";
import { OUTCOME_TEXT, outcomeOf } from "./owner";
import type { DecodedRevert } from "./revert";
import { poolVerdict } from "./revert";
import { NARROWED, statusName } from "./status";

/*
  What a contract's refusal means and what to do about it, in the page's
  words. The contract's own error name is always shown next to it. An error
  this file does not know is shown by name alone.
*/

export type ErrorText = { title: string; next: string };

export function errorText(error: DecodedRevert): ErrorText {
  const pool = poolVerdict(error);
  if (pool?.kind === "pool-marked") return { title: `The pool is ${statusName(pool.status).toLowerCase()}`, next: "GuardedSwap does not swap through it until it passes the test." };
  if (pool?.kind === "pool-changed") return { title: "The pool just changed and its mark is on the way", next: "GuardedSwap does not swap through it until Reactive reports the change and it is open." };
  switch (error.name) {
    case "Expired":
    case "DeadlinePassed":
      return { title: "The deadline passed", next: "Take a new quote and sign again." };
    case "TooLittleReceived":
      return { title: "The price moved past your minimum", next: "Take a new quote and sign again." };
    case "MinimumAmountInsufficient":
      return { title: "The pool's price moved past the card's minimum", next: "Nothing moved. The card takes the minimum from the price again in a few seconds; check it and sign again." };
    case "PartialFill":
      return { title: "The pool can no longer fill the whole amount", next: "Try a smaller amount." };
    case "UnknownPool":
      return { title: "This pool was not opened on the watched hook", next: "Reload the page and pick another pool." };
    case "WrongWatchFee": {
      const [, required] = error.args as readonly [bigint, bigint];
      return { title: `The watch fee is now ${fmtEth(required)} ETH`, next: "The page reads it again. Press the button again." };
    }
    case "FeeUnchanged": {
      const [fee] = error.args as readonly [number];
      return { title: `The fee is already ${fmtFee(Number(fee))}`, next: "There is nothing to change." };
    }
    case "NotPoolOwner":
      return { title: "Only the pool's owner can change its fee", next: "Connect the wallet that opened the pool." };
    case "TestFailed": {
      const [, outcome] = error.args as readonly [unknown, number];
      return { title: `The test did not pass: ${OUTCOME_TEXT[outcomeOf(Number(outcome))]}`, next: "The pool stays as it was. Try again when that has changed." };
    }
    case "NotStable":
      return { title: "The newest change is too fresh", next: "Wait for the quiet time to pass and try again." };
    case "ChangeNotReported":
      return { title: "The pool changed while the test was on its way", next: "Wait for the mark, then run the test again." };
    case "NotMarked":
      return { title: "The pool is already open", next: "There is nothing to reopen." };
    case "OperatorOnly":
      return { title: "The pool is blocked", next: "Only PoolGuard's owner can open it." };
    case "NeedMoreGas":
      // Since contracts 0b46765 every deposit into the tank needs this gas left, not only one that tops the watch up.
      return { title: "The gas limit was too low for the watch fee's deposit", next: "Press the button again and keep the gas limit the page gives your wallet." };
    case "NoPoolsLeft":
      return { title: "The hook has no room for another pool", next: "Use a pool you already opened." };
    default:
      return { title: `The contract refused it (${error.name})`, next: "Nothing moved. Check the transaction on the explorer." };
  }
}

/** The two sentences for a swap the contract cancelled, one for each reason. */
export function cancelledLine(v: { kind: "pool-marked"; status: number } | { kind: "pool-changed" }): string {
  return v.kind === "pool-marked"
    ? `Its mark was already there: ${statusName(v.status)}${v.status >= NARROWED ? ". GuardedSwap read it inside your transaction and stopped." : "."}`
    : "It had changed a moment before and its mark was still on the way. GuardedSwap saw the unreported change inside your transaction and stopped.";
}
