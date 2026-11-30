import { describe, expect, it } from "vitest";
import { EMPTY_PROGRESS, isComplete, readPendingReceipt, resumeFrom, sendSwapSteps, type Receipt, type StepTx, type SwapProgress } from "./swap-steps";

/*
  The swap card's send-and-wait loop, with the wallet and the chain injected. The path from review t11p on 0f78260:
  approval confirmed -> swap rejected in the wallet -> a fresh quote fails -> sign again -> the swap's receipt is late.
  The swap must go out once, and the late receipt must be read as the swap's, not the approval's.
*/

const APPROVE: StepTx = { to: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", data: "0x095ea7b3aa", value: "0" };
const SWAP: StepTx = { to: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", data: "0xe21fd0e9bb", value: "0" };
const STEPS = [APPROVE, SWAP];

function chain(receipts: Record<string, Receipt[]>) {
  const sent: StepTx[] = [];
  let n = 0;
  return {
    sent,
    send: async (tx: StepTx, reject?: boolean) => {
      if (reject) throw new Error("User rejected the request.");
      sent.push(tx);
      return `0x${(++n).toString(16).padStart(64, "0")}` as `0x${string}`;
    },
    receipt: (hash: string): Receipt => (receipts[hash] ?? ["missing"]).shift() ?? "missing",
  };
}

const h = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;

describe("swap steps", () => {
  it("sends the swap once on the review's path, and reads the late receipt as the swap's", async () => {
    const c = chain({ [h(1)]: ["success"], [h(2)]: ["missing", "success"] });
    let progress: SwapProgress = EMPTY_PROGRESS;
    const track = (p: SwapProgress) => (progress = p);

    // 1. The approval is confirmed; the swap is rejected in the wallet.
    let rejectSwap = true;
    await expect(
      sendSwapSteps(STEPS, progress, { send: (tx) => c.send(tx, tx === SWAP && rejectSwap), wait: async (hash) => c.receipt(hash), onProgress: track }),
    ).rejects.toThrow(/rejected/);
    expect(progress.confirmed.map((x) => x.step)).toEqual([0]);
    expect(progress.pending).toBeNull();

    // 2. A fresh quote fails: nothing about the confirmed approval is lost (the progress is not touched).
    // 3. Sign again with the same approval: only the swap goes out; its receipt is late.
    rejectSwap = false;
    expect(resumeFrom(progress, STEPS)).toBe(1);
    const second = await sendSwapSteps(STEPS, progress, { send: (tx) => c.send(tx), wait: async (hash) => c.receipt(hash), onProgress: track });
    expect(second.outcome).toBe("unconfirmed");
    expect(progress.pending).toEqual({ step: 1, hash: h(2), tx: SWAP });

    // 4. While a step waits for its receipt, nothing is sent again.
    const blocked = await sendSwapSteps(STEPS, progress, { send: (tx) => c.send(tx), wait: async (hash) => c.receipt(hash), onProgress: track });
    expect(blocked.outcome).toBe("unconfirmed");

    // 5. The late receipt is the swap's (step 1, the last one): done, not "sign again".
    const read = await readPendingReceipt(progress, STEPS.length, async (hash) => c.receipt(hash));
    expect(read.outcome).toBe("done");
    expect(read.progress.confirmed.map((x) => x.step)).toEqual([0, 1]);
    expect(c.sent).toEqual([APPROVE, SWAP]);
  });

  it("resumes after a confirmed approval only when the new card's approval is the same; otherwise starts over", () => {
    const progress: SwapProgress = { confirmed: [{ step: 0, hash: h(1) as `0x${string}`, tx: APPROVE }], pending: null };
    expect(resumeFrom(progress, STEPS)).toBe(1);
    expect(resumeFrom(progress, [{ ...APPROVE, data: "0x095ea7b3cc" }, SWAP])).toBe(0);
    expect(resumeFrom(progress, [{ ...APPROVE, to: SWAP.to }, SWAP])).toBe(0);
  });

  it("a reverted step clears its wait and confirms nothing", async () => {
    const c = chain({ [h(1)]: ["reverted"] });
    let progress: SwapProgress = EMPTY_PROGRESS;
    const out = await sendSwapSteps(STEPS, progress, { send: (tx) => c.send(tx), wait: async (hash) => c.receipt(hash), onProgress: (p) => (progress = p) });
    expect(out.outcome).toBe("reverted");
    expect(progress).toEqual({ confirmed: [], pending: null });
  });

  it("sends nothing once the swap is confirmed, even with a new quote whose calldata differs (review t11p on 4e10846)", async () => {
    const c = chain({ [h(1)]: ["success"], [h(2)]: ["success"] });
    let progress: SwapProgress = EMPTY_PROGRESS;
    const io = { send: (tx: StepTx) => c.send(tx), wait: async (hash: `0x${string}`) => c.receipt(hash), onProgress: (p: SwapProgress) => (progress = p) };
    expect((await sendSwapSteps(STEPS, progress, io)).outcome).toBe("done");
    expect(isComplete(progress, STEPS.length)).toBe(true);
    // 30 seconds later the card builds a fresh quote: new calldata for both steps.
    const fresh = [{ ...APPROVE, data: "0x095ea7b3dd" as `0x${string}` }, { ...SWAP, data: "0xe21fd0e9ee" as `0x${string}` }];
    const again = await sendSwapSteps(fresh, progress, io);
    expect(again.outcome).toBe("done");
    expect(c.sent).toEqual([APPROVE, SWAP]);
  });

  it("keeps the pending step's transaction with it", async () => {
    const c = chain({ [h(1)]: ["missing"] });
    let progress: SwapProgress = EMPTY_PROGRESS;
    await sendSwapSteps(STEPS, progress, { send: (tx) => c.send(tx), wait: async (hash) => c.receipt(hash), onProgress: (p) => (progress = p) });
    expect(progress.pending).toEqual({ step: 0, hash: h(1), tx: APPROVE });
  });
});
