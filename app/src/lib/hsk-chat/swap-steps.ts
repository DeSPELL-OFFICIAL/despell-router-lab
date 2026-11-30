import type { Hex } from "./types";

/*
  The swap card's send-and-wait loop, with the wallet (send) and the chain
  (wait, read) passed in, so its paths can be tested.

  What has happened is kept as steps, never as a count of hashes: `confirmed`
  holds the steps whose receipts said success (with the transaction sent), and
  `pending` the one step sent but not yet confirmed, by its index. Nothing that
  fails later (a rejected signature, a quote that cannot be fetched) clears
  them, and while a step is pending nothing is sent.
*/

export type StepTx = { to: Hex; data: Hex; value: string };
export type Receipt = "success" | "reverted" | "missing";
export type SwapProgress = {
  confirmed: ReadonlyArray<{ step: number; hash: Hex; tx: StepTx }>;
  pending: { step: number; hash: Hex; tx: StepTx } | null;
};

export const EMPTY_PROGRESS: SwapProgress = { confirmed: [], pending: null };

export type SwapIo = {
  send: (tx: StepTx) => Promise<Hex>;
  /** The receipt of `hash`, waited for a bounded time: "missing" when it did not come in that time. */
  wait: (hash: Hex) => Promise<Receipt>;
  /** Called after every change, so the card keeps the latest progress even if a later step throws. */
  onProgress: (progress: SwapProgress) => void;
};

const sameTx = (a: StepTx, b: StepTx) => a.to.toLowerCase() === b.to.toLowerCase() && a.data.toLowerCase() === b.data.toLowerCase() && a.value === b.value;

/** The swap is finished once its last step is confirmed: the card is done and sends nothing more, whatever a new quote says. */
export function isComplete(progress: SwapProgress, totalSteps: number): boolean {
  return totalSteps > 0 && progress.confirmed.some((c) => c.step === totalSteps - 1);
}

/**
 * Where signing resumes: after the confirmed steps, but only if each of them is exactly the new card's step (the same
 * approval: contract, spender and amount, which are all in its calldata). Otherwise from the start.
 */
export function resumeFrom(progress: SwapProgress, steps: readonly StepTx[]): number {
  const n = progress.confirmed.length;
  for (let i = 0; i < n; i++) {
    const c = progress.confirmed[i]!;
    if (c.step !== i || !steps[i] || !sameTx(c.tx, steps[i]!)) return 0;
  }
  return n;
}

/**
 * Sends the steps from where the progress allows, waiting for each receipt. A rejected signature or a failed send
 * throws (the progress so far was already reported). Nothing is sent while a step is pending.
 */
export async function sendSwapSteps(
  steps: readonly StepTx[],
  start: SwapProgress,
  io: SwapIo,
): Promise<{ progress: SwapProgress; outcome: "done" | "unconfirmed" | "reverted" }> {
  if (start.pending) return { progress: start, outcome: "unconfirmed" };
  if (isComplete(start, steps.length)) return { progress: start, outcome: "done" };
  const from = resumeFrom(start, steps);
  let progress: SwapProgress = { confirmed: start.confirmed.slice(0, from), pending: null };
  io.onProgress(progress);
  for (let i = from; i < steps.length; i++) {
    const hash = await io.send(steps[i]!);
    progress = { confirmed: progress.confirmed, pending: { step: i, hash, tx: steps[i]! } };
    io.onProgress(progress);
    const receipt = await io.wait(hash);
    if (receipt === "missing") return { progress, outcome: "unconfirmed" };
    if (receipt === "reverted") {
      progress = { confirmed: progress.confirmed, pending: null };
      io.onProgress(progress);
      return { progress, outcome: "reverted" };
    }
    progress = { confirmed: [...progress.confirmed, { step: i, hash, tx: steps[i]! }], pending: null };
    io.onProgress(progress);
  }
  return { progress, outcome: "done" };
}

/**
 * Reads the receipt of the pending step, by the step number recorded when it was sent. "done" when that was the last
 * step, "resume" when later steps remain (signing continues after it).
 */
export async function readPendingReceipt(
  progress: SwapProgress,
  totalSteps: number,
  read: (hash: Hex) => Promise<Receipt>,
): Promise<{ progress: SwapProgress; outcome: "done" | "resume" | "unconfirmed" | "reverted" }> {
  const p = progress.pending;
  if (!p) return { progress, outcome: progress.confirmed.length >= totalSteps ? "done" : "resume" };
  const r = await read(p.hash);
  if (r === "missing") return { progress, outcome: "unconfirmed" };
  if (r === "reverted") return { progress: { confirmed: progress.confirmed, pending: null }, outcome: "reverted" };
  const next: SwapProgress = { confirmed: [...progress.confirmed, { step: p.step, hash: p.hash, tx: p.tx }], pending: null };
  return { progress: next, outcome: p.step >= totalSteps - 1 ? "done" : "resume" };
}
