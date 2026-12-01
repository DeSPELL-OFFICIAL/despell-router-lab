import type { TransactionReceipt } from "viem";
import { describe, expect, it } from "vitest";
import { runSigning, type SignDeps, type WaitResult } from "@/lib/swap/sign-loop";
import { bestQuote } from "./board";
import { board, OWNER, PLATFORM, pool, START_PRICE, T } from "./fixture";
import { buildOpenPlan } from "./owner-plan";
import type { OwnerPanel } from "@/components/reactive/owner-panel";
import type { SwapPanel } from "@/components/reactive/swap-panel";
import { afterCheck, afterRun, asSigningPlan, canSendRefused, isBusy, outcomeOf, phaseNow, stillApproved, type RunOutcome } from "./run";
import { decodeRevert, type Failed } from "./simulate";
import { guardedSwapAbi } from "./abi";
import { encodeErrorResult } from "viem";
import { buildSwapPlan } from "./swap-plan";

const quote = bestQuote(board([pool(0)]))!;
const swap = buildSwapPlan(PLATFORM, quote, { account: OWNER, usdc: 10n ** 7n, eth: 10n ** 16n, allowance: 0n }, T);
const open = buildOpenPlan(PLATFORM, OWNER, { sqrtPriceX96: START_PRICE, fee: 500, watchFee: 1n }, T);
const H = `0x${"ab".repeat(32)}` as const;
const receipt = (status: "success" | "reverted" = "success") => ({ status, transactionHash: H, blockNumber: 5n, logs: [] }) as unknown as TransactionReceipt;

function deps(over: Partial<SignDeps> = {}): SignDeps {
  return {
    simulate: async () => ({ ok: true }),
    send: async () => H,
    wait: async (): Promise<WaitResult> => ({ receipt: receipt(), replacement: null }),
    nonceOf: async () => 1,
    stopReason: () => null,
    onPhase: () => {},
    nowMs: () => T * 1000,
    sleep: async () => {},
    ...over,
  };
}

describe("the lab's signing loop on this page's plans", () => {
  it("signs every transaction and ends on the last", async () => {
    const sent: string[] = [];
    const run = (plan: typeof swap | typeof open) => runSigning(asSigningPlan(plan), deps({ send: async (tx) => (sent.push(tx.to), H) }));
    expect(await run(swap)).toMatchObject({ kind: "done", step: 1 });
    expect(await run(open)).toMatchObject({ kind: "done", step: 0 });
    expect(sent).toEqual([...swap.steps, ...open.steps].map((s) => s.tx.to));
  });
  it("stops before the wallet when the fresh check says: the pool changed", async () => {
    const result = await runSigning(asSigningPlan(swap), deps({ freshCheck: async () => "Pool A just changed" }));
    const update = afterRun(swap, result, 9);
    expect(update).toMatchObject({ frozen: "release", note: null, phase: { kind: "blocked", at: 9, problem: { title: "Stopped before your wallet: Pool A just changed" } } });
  });
});

describe("after signing", () => {
  it("done and reverted keep the plan on screen", () => {
    expect(afterRun(open, { kind: "done", step: 0, hash: H, receipt: receipt() }, 1)).toMatchObject({ frozen: "keep", phase: { kind: "done" } });
    expect(afterRun(swap, { kind: "reverted", step: 1, hash: H }, 1)).toMatchObject({ frozen: "keep", phase: { kind: "reverted", step: 1, total: 2 }, note: stillApproved(swap, 1) });
    expect(afterRun(open, { kind: "reverted", step: 0, hash: H }, 1).note).toBeNull();
  });
  it("a declined signature says nothing was sent; a confirmed approval is named", () => {
    const declined = { code: 4001, message: "User rejected the request." };
    // Ready again at once, and the card says why until the next press: a fresh simulation must not wipe it.
    expect(afterRun(swap, { kind: "error", step: 0, error: declined }, 1)).toEqual({
      frozen: "release",
      note: "Declined in your wallet. Nothing was sent. Press the button again when you are ready.",
      phase: { kind: "idle" },
    });
    expect(afterRun(swap, { kind: "error", step: 1, error: declined }, 1).note).toContain("may still take 10 USDC");
    const noGas = { message: "insufficient funds for gas * price + value" };
    expect(afterRun(swap, { kind: "error", step: 0, error: noGas }, 1)).toMatchObject({ frozen: "release", note: null, phase: { kind: "blocked", at: 1 } });
    expect(stillApproved(open, 1)).toBeNull();
  });
  it("not confirmed keeps the card locked until it is checked again", () => {
    const u = afterRun(open, { kind: "unconfirmed", step: 0, hash: H, nonce: 3, error: new Error("timeout") }, 1);
    expect(u).toMatchObject({ frozen: "keep", phase: { kind: "unconfirmed", nonce: 3 } });
    expect(isBusy(u.phase!)).toBe(true);
  });
});

describe("after [Check again]", () => {
  it("settles, keeps waiting, or releases without offering a new plan", () => {
    expect(afterCheck(open, 0, { kind: "pending", reason: "x" }, 1)).toMatchObject({ phase: null, frozen: "keep" });
    const released = afterCheck(open, 0, { kind: "released", reason: "dropped" }, 1);
    expect(released).toMatchObject({ frozen: "release", phase: { kind: "blocked" } });
    expect(phaseNow(released.phase!, 10 ** 15).kind).toBe("blocked");
    expect(afterCheck(open, 0, { kind: "confirmed", hash: H, receipt: receipt() }, 1)).toMatchObject({ phase: { kind: "done" } });
    const approved = afterCheck(swap, 0, { kind: "confirmed", hash: H, receipt: receipt() }, 5);
    expect(approved).toMatchObject({ frozen: "release", phase: { kind: "blocked", at: 5 } });
    expect(phaseNow(approved.phase!, 4).kind).toBe("blocked");
    expect(phaseNow(approved.phase!, 6).kind).toBe("idle");
    expect(afterCheck(swap, 1, { kind: "reverted", hash: H }, 1)).toMatchObject({ phase: { kind: "reverted" } });
    expect(afterCheck(swap, 1, { kind: "stopped", reason: "cancelled" }, 1)).toMatchObject({ frozen: "release" });
  });
});

describe("what a host page hears when a run ends", () => {
  // Type-only: both props are optional, so a page that passes nothing renders the panels as before.
  const heard: RunOutcome[] = [];
  const swapProps: Parameters<typeof SwapPanel>[0] = { onOutcome: (o) => void heard.push(o) };
  const ownerProps: Parameters<typeof OwnerPanel>[0] = {};
  const settle = (props: { onOutcome?: (o: RunOutcome) => void }, phase: Parameters<typeof outcomeOf>[0]) => {
    const o = outcomeOf(phase);
    if (o) props.onOutcome?.(o);
  };

  it("the swap card: its swap's hash, done or reverted, and nothing for a run that did not end", () => {
    settle(swapProps, afterRun(swap, { kind: "done", step: 1, hash: H, receipt: receipt() }, 1).phase);
    settle(swapProps, afterRun(swap, { kind: "reverted", step: 1, hash: H }, 1).phase);
    settle(swapProps, afterRun(swap, { kind: "error", step: 0, error: { code: 4001, message: "User rejected the request." } }, 1).phase);
    settle(swapProps, afterRun(swap, { kind: "stopped", step: 0, reason: "Pool A just changed" }, 1).phase);
    settle(swapProps, afterRun(swap, { kind: "unconfirmed", step: 1, hash: H, nonce: 1, error: new Error("timeout") }, 1).phase);
    expect(heard).toEqual([{ kind: "done", hash: H }, { kind: "reverted", hash: H }]);
  });
  it("the owner's card: a signed step, the swap sent to be refused, and a step confirmed only by [Check again]", () => {
    expect(outcomeOf(afterRun(open, { kind: "done", step: 0, hash: H, receipt: receipt() }, 1).phase)).toEqual({ kind: "done", hash: H });
    expect(outcomeOf({ kind: "reverted", step: 1, total: 2, hash: H })).toEqual({ kind: "reverted", hash: H });
    expect(outcomeOf(afterCheck(open, 0, { kind: "confirmed", hash: H, receipt: receipt() }, 1).phase)).toEqual({ kind: "done", hash: H });
    expect(outcomeOf({ kind: "idle" })).toBeNull();
    expect(outcomeOf(null)).toBeNull();
    // Passing nothing hears nothing and changes nothing.
    expect(() => settle(ownerProps, { kind: "reverted", step: 0, total: 1, hash: H })).not.toThrow();
  });
});

describe("sending a refused swap anyway", () => {
  const refused = decodeRevert(encodeErrorResult({ abi: guardedSwapAbi, errorName: "PoolNotOpen", args: [pool(0).id, 2] }))!;
  const sim: Failed = { ok: false, planId: swap.id, block: 9n, kind: "revert", reason: "PoolNotOpen", error: refused };
  it("only a swap GuardedSwap refused, simulated for this very plan and not shown before the latest inputs", () => {
    expect(canSendRefused({ plan: swap, sim }, false)).toBe(true);
    expect(canSendRefused({ plan: swap, sim }, true)).toBe(false);
    expect(canSendRefused({ plan: swap, sim: { ...sim, planId: open.id } }, false)).toBe(false);
    // A simulation that passed, or that failed for another reason, is not a refusal to look at.
    expect(canSendRefused({ plan: swap, sim: { ok: true, planId: swap.id, block: 9n, ethDelta: 0n, usdcDelta: 0n, gas: [1n], gasPrice: 1n } }, false)).toBe(false);
    expect(canSendRefused({ plan: swap, sim: { ...sim, error: { name: "TooLittleReceived", args: [] } } }, false)).toBe(false);
  });
});
