import { describe, expect, it } from "vitest";
import { fresh, OWNER, PLATFORM, pool, T } from "@/lib/reactive/fixture";
import { UNISWAP } from "@/lib/reactive/platform";
import { A, B, BOARD, CHANGE_TX, ctxWith, fakeReads, SWAP_TX } from "./test-kit";
import { findNamed, isOurs, ownerTool, poolsTool, swapTool, whyPoolTool, whyTxTool } from "./tools";

const text = (r: { say: string[] }) => r.say.join(" ");

describe("the chat's tools", () => {
  it("say nothing but that the contracts are not there before they are deployed", async () => {
    const r = await swapTool(ctxWith({ platform: null }), { amountUsdc: "10" });
    expect(r.ok).toBe(false);
    expect(r.card).toBeUndefined();
    expect(text(r)).toContain("not deployed");
  });

  it("quote a swap from the board, name the pool left out, and show the swap card with the amount only", async () => {
    const r = await swapTool(ctxWith(), { amountUsdc: "10", buyToken: "ETH" });
    expect(r.ok).toBe(true);
    expect(r.card).toEqual({ kind: "swap", amountIn: "10000000" });
    expect(text(r)).toContain("Quote at Base Sepolia block 10: 10 USDC for ≈ 0.0032 ETH through Pool B, fee 0.05%.");
    expect(text(r)).toContain("Left out of the route: Pool A (Narrowed · 3 s ago).");
  });

  it("refuse another token and amounts it cannot quote", async () => {
    expect((await swapTool(ctxWith(), { amountUsdc: "10", buyToken: "BTC" })).ok).toBe(false);
    expect((await swapTool(ctxWith(), { amountUsdc: "101" })).ok).toBe(false);
    expect((await swapTool(ctxWith(), { amountUsdc: "-1" })).ok).toBe(false);
    expect((await swapTool(ctxWith(), { amountUsdc: "10 USDC" })).card).toEqual({ kind: "swap", amountIn: "10000000" });
  });

  it("say when the chain does not answer, without a card", async () => {
    const r = await swapTool(ctxWith({ reads: fakeReads({ board: () => Promise.reject(new Error("down")) }) }), { amountUsdc: "10" });
    expect(r).toMatchObject({ ok: false });
    expect(r.card).toBeUndefined();
  });

  it("list every pool with its state and the best open one", async () => {
    const r = await poolsTool(ctxWith(), {});
    expect(text(r)).toContain("Pool A: Narrowed · 3 s ago, fee 10%");
    expect(text(r)).toContain("left out of the route");
    expect(text(r)).toContain("The best open pool for 10 USDC is Pool B, ≈ 0.0032 ETH.");
  });

  it("find a pool by its name or id", () => {
    expect(findNamed(BOARD, "Pool A")?.id).toBe(A.id);
    expect(findNamed(BOARD, "b")?.id).toBe(B.id);
    expect(findNamed(BOARD, A.id)?.id).toBe(A.id);
    expect(findNamed(BOARD, "Pool Q")).toBeUndefined();
  });

  it("walk the owner's path from the chain: no wallet, no pool, and a pool that is new", async () => {
    expect(text(await ownerTool(ctxWith(), { want: "open" }))).toContain("No wallet is connected");
    const other = "0x9999999999999999999999999999999999999999" as const;
    const none = await ownerTool(ctxWith({ account: other }), { want: "open" });
    expect(none.card).toEqual({ kind: "owner" });
    expect(text(none)).toContain("Next step on the card: Open your pool.");
    const mine = fresh(2, { owner: OWNER });
    const r = await ownerTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [B, mine], ownerRead: { preview: { outcome: "NoLiquidity", retryAt: null, lossBps: 0 }, fillsTrial: false, trialOut: 0n, block: 10n } }) }), { want: "raise" });
    expect(text(r)).toContain("your pool is Pool C, Narrowed · new, not tested yet");
    expect(text(r)).toContain("Next step on the card: Add a little liquidity.");
    expect(text(r)).toContain("not the next step yet");
  });

  it("answer whether the pool can open again from PoolTester's own preview", async () => {
    const mine = pool(2, { owner: OWNER, change: 3, lpFee: 500, mark: { status: 2, markedAt: T - 10, change: 3 } });
    const quiet = { preview: { outcome: "NotStable" as const, retryAt: T + 40, lossBps: 0 }, fillsTrial: true, trialOut: 1n, block: 10n };
    const r = await ownerTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [B, mine], ownerRead: quiet }) }), { want: "test" });
    expect(text(r)).toContain("The test would not pass now: the newest change is too fresh.");
    expect(text(r)).toContain("The quiet time ends in 40 s.");
    expect(text(r)).toContain("Next step on the card: Pass the test again.");
    const passes = await ownerTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [B, mine] }) }), { want: "test" });
    expect(text(passes)).toContain("The test passes now");
  });

  it("say why a pool is marked, with the change, the mark and the seconds as measured", async () => {
    const r = await whyPoolTool(ctxWith(), { pool: "Pool A" });
    expect(text(r)).toContain("PoolGuard marked Pool A Narrowed (reason: fee_changed)");
    expect(text(r)).toContain(`fee 0.05% → 10% at Base Sepolia block 8 (transaction ${CHANGE_TX})`);
    expect(text(r)).toContain("2 s · 2 blocks (whole-second block times) after the change.");
    expect(text(r)).toContain("Marks only tighten");
    const sim = await whyPoolTool(ctxWith({ rehearsal: "fork" }), {});
    expect(sim.simulated).toBe(true);
    expect(text(sim)).toContain("simulated: on this local fork");
    expect((await whyPoolTool(ctxWith(), { pool: "Pool Q" })).ok).toBe(false);
    // The wallet's newest closed pool, as the owner card shows it.
    const older = pool(2, { owner: OWNER, mark: { status: 2, markedAt: T - 50, change: 1 }, change: 1 });
    const newer = pool(3, { owner: OWNER, mark: { status: 2, markedAt: T - 5, change: 1 }, change: 1 });
    expect(text(await whyPoolTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [B, older, newer] }) }), {}))).toContain("Pool D is Narrowed");
  });

  it("say why a swap was cancelled only as the replay found, with the fee spent", async () => {
    const reverted = { found: true as const, from: OWNER, to: PLATFORM.guardedSwap, status: "reverted" as const, block: 11n, gasSpent: 21_000_000_000n, verdict: { kind: "pool-changed" as const, poolId: A.id, change: 2, reported: 1 } };
    const r = await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: fakeReads({ txRead: reverted }) }), {});
    expect(text(r)).toContain("Cancelled: the pool just changed. Pool A was at change 2 and Reactive had reported change 1");
    expect(text(r)).toContain("the USDC stayed in the wallet, and only the network fee was spent (0.00000002 ETH)");
    const unsure = await whyTxTool(ctxWith({ reads: fakeReads({ txRead: { ...reverted, verdict: { kind: "not-confirmed", why: "the state it ran on could not be read" } } }) }), { hash: SWAP_TX });
    expect(text(unsure)).toContain("why is not confirmed");
    expect(text(unsure)).not.toContain("Cancelled");
    expect((await whyTxTool(ctxWith(), {})).ok).toBe(false);
    expect((await whyTxTool(ctxWith(), { hash: "0x12" })).ok).toBe(false);
    const liquidity = await whyTxTool(ctxWith({ reads: fakeReads({ txRead: { ...reverted, to: UNISWAP.positionManager, verdict: { kind: "contract-error" as const, name: "DeadlinePassed", args: [] } } }) }), { hash: SWAP_TX });
    expect(text(liquidity)).toContain("DeadlinePassed");
    const elsewhere = await whyTxTool(ctxWith({ reads: fakeReads({ txRead: { ...reverted, to: OWNER } }) }), { hash: SWAP_TX });
    expect(text(elsewhere)).toContain("not sent to this platform's contracts");
    // A hash the chain does not know is not a read: no sentence of it may back the model's words.
    const unknown = await whyTxTool(ctxWith(), { hash: SWAP_TX });
    expect(unknown).toMatchObject({ ok: false, say: ["That transaction is not on Base Sepolia."] });
    expect(isOurs(PLATFORM, UNISWAP.positionManager)).toBe(true);
    expect(isOurs(PLATFORM, OWNER)).toBe(false);
    expect(isOurs(PLATFORM, null)).toBe(false);
  });

  it("name the judgement sentences the answer always carries, and the time only as measured", async () => {
    const swap = await swapTool(ctxWith(), { amountUsdc: "10" });
    expect(swap.verdict).toEqual(swap.say.slice(0, 2));
    expect(swap.say[2]).not.toMatch(/\d/u);
    const why = await whyPoolTool(ctxWith(), { pool: "Pool A" });
    expect(why.verdict.join(" ")).toContain("PoolGuard wrote the mark at block 10");
    expect(why.facts?.took).toEqual({ keys: ["dur:s:2", "dur:block:2"], pool: "Pool A" });
    for (const v of why.verdict) expect(why.say).toContain(v);
  });
});
