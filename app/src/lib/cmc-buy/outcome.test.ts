import type { Hex, TransactionReceipt } from "viem";
import { describe, expect, it } from "vitest";
import { BUYER, QUOTE } from "./fixtures";
import { afterBuyRecheck, afterBuySigning } from "./outcome";
import { buildBuyPlan } from "./plan";

const plan = buildBuyPlan({ quote: QUOTE, wallet: { account: BUYER, usdcBalance: BigInt(5_000_000), allowance: BigInt(0) }, quotedAtMs: 0 });
const HASH = "0x00000000000000000000000000000000000000000000000000000000000000aa" as Hex;
const receipt = { blockNumber: BigInt(7), transactionHash: HASH, status: "success", logs: [] } as unknown as TransactionReceipt;

describe("afterBuySigning", () => {
  it("keeps the plan after a confirmed swap and reports what arrived", () => {
    const u = afterBuySigning(plan, { kind: "done", step: 1, hash: HASH, receipt }, 0, () => BigInt(659_000));
    expect(u).toEqual({ phase: { kind: "done", hash: HASH, received: BigInt(659_000), block: BigInt(7) }, frozen: "keep", notice: null });
  });

  it("says the exact approval stays when signing stops after it", () => {
    const u = afterBuySigning(plan, { kind: "stopped", step: 1, reason: "the quote is about to expire" }, 5, () => null);
    expect(u.frozen).toBe("release");
    expect(u.phase).toEqual({ kind: "blocked", reason: "the quote is about to expire", at: 5 });
    expect(u.notice).toContain("Still approved: LI.FI's Diamond 0x1231…4EaE may spend 1 USDC");
    expect(afterBuySigning(plan, { kind: "stopped", step: 0, reason: "x" }, 5).notice).not.toContain("Still approved");
    // BNB Smart Chain's USDC has 18 decimals: 10 USDC is 10e18 units and still reads as 10.
    const bsc = { ...plan, usdcDecimals: 18, amountIn: BigInt(10) * BigInt(10) ** BigInt(18) };
    expect(afterBuySigning(bsc, { kind: "stopped", step: 1, reason: "x" }, 5).notice).toContain("may spend 10 USDC.");
  });

  it("tells a decline from a wallet error, and says nothing was sent on the first step", () => {
    const declined = afterBuySigning(plan, { kind: "error", step: 0, error: Object.assign(new Error("User rejected the request."), { code: 4001 }) }, 1);
    expect(declined.notice).toBe("Declined in your wallet. Nothing was sent.");
    const failed = afterBuySigning(plan, { kind: "error", step: 1, error: new Error("insufficient funds") }, 1);
    expect(failed.notice).toMatch(/^Not sent: insufficient funds\. Still approved: .* The swap was not sent\.$/);
  });

  it("keeps the plan frozen while a sent transaction is unconfirmed", () => {
    const u = afterBuySigning(plan, { kind: "unconfirmed", step: 1, hash: HASH, nonce: 4, error: new Error("timeout") }, 1);
    expect(u).toMatchObject({ frozen: "keep", phase: { kind: "unconfirmed", step: 1, total: 2, hash: HASH, nonce: 4 } });
  });
});

describe("afterBuyRecheck", () => {
  it("finishes on a confirmed swap, releases a confirmed approval, and stays off until reload when released", () => {
    expect(afterBuyRecheck(plan, 1, { kind: "confirmed", hash: HASH, receipt }, 1, () => BigInt(1)).phase).toMatchObject({ kind: "done", received: BigInt(1) });
    const approval = afterBuyRecheck(plan, 0, { kind: "confirmed", hash: HASH, receipt }, 1);
    expect(approval).toMatchObject({ frozen: "release", phase: { kind: "blocked", at: 1 } });
    const released = afterBuyRecheck(plan, 1, { kind: "released", reason: "nonce used" }, 1);
    expect(released.phase).toEqual({ kind: "blocked", reason: "nonce used" });
    expect(afterBuyRecheck(plan, 1, { kind: "pending", reason: "429" }, 1)).toMatchObject({ phase: null, frozen: "keep" });
  });
});
