import { describe, expect, it } from "vitest";
import { notRead } from "./claims";
import { A, ctxWith, fakeReads, SWAP_TX } from "./test-kit";
import { ownerTool, poolsTool, swapTool, whyPoolTool, whyTxTool } from "./tools";
import { OWNER, PLATFORM, pool } from "@/lib/reactive/fixture";

const clean = (answer: string, r: Parameters<typeof notRead>[1]) => expect(notRead(answer, r), answer).toEqual([]);
const caught = (answer: string, r: Parameters<typeof notRead>[1]) => expect(notRead(answer, r).length, answer).toBeGreaterThan(0);

describe("what the model says is what the tools read", () => {
  it("lets every tool's own sentences through", async () => {
    const results = [await poolsTool(ctxWith(), {}), await swapTool(ctxWith(), { amountUsdc: "10" }), await whyPoolTool(ctxWith(), { pool: "Pool A" }), await whyPoolTool(ctxWith({ rehearsal: "fork" }), {}), await ownerTool(ctxWith({ account: OWNER }), { want: "test" })];
    for (const r of results) clean(r.say.join(" "), [r]);
  });

  it("holds a number to its unit", async () => {
    const r = [await whyPoolTool(ctxWith(), { pool: "Pool A" })];
    clean("변경 2 s 뒤에 표시가 적혔어요.", r);
    clean("2초 뒤에 표시가 적혔어요.", r);
    // 8, 10 and 3 are there, as blocks and an age; no time of 8 s or 10 s is.
    caught("8초 뒤에 표시가 적혔어요.", r);
    caught("It took 10 seconds.", r);
    const q = [await swapTool(ctxWith(), { amountUsdc: "10" })];
    caught("You get 10 ETH.", q);
    clean("You pay 10 USDC for ≈ 0.0032 ETH.", q);
  });

  it("turns away numbers written as words and times without a number", async () => {
    const r = [await whyPoolTool(ctxWith(), { pool: "Pool A" })];
    for (const t of ["It took one second.", "It took about a second.", "일 초 만에 막혔어요.", "몇 초 걸렸어요.", "두 블록 만에 표시됐어요.", "Reactive marked it instantly.", "즉시 표시됐어요."]) caught(t, r);
  });

  it("takes no number from the person, and none without a read", () => {
    caught("Yes, 1 second.", []);
    caught("500 USDC is fine.", []);
    caught("Pool A is open.", []);
    caught("Your pool is open now.", []);
    caught("The pool is narrowed.", []);
    clean("When a pool is narrowed, GuardedSwap refuses it.", []);
    caught("풀이 지금 열려 있어요.", []);
    caught("Your swap was cancelled.", []);
    clean("I can quote a USDC to ETH swap, open your pool or say why a pool is marked, on a Uniswap v4 hook.", []);
  });

  it("holds a state to the pool it was read for", async () => {
    const r = [await poolsTool(ctxWith(), {})];
    for (const t of ["Pool A is Narrowed and Pool B is open.", "풀 A는 막혔고 풀 B는 열려 있어요.", "A 풀은 빠졌어요.", "Pool A is not open.", "Pool A can open again after the test."]) clean(t, r);
    for (const t of ["Pool A is open.", "Pool B is narrowed.", "풀 A는 열려 있어요.", "풀 B는 막혔어요.", "Pool A is not narrowed.", "Pool A is Blocked.", "Pool C is open.", "Pool A is open and Pool B is narrowed."]) caught(t, r);
  });

  it("gives a listed pool the claim said of the list, and reads past marks, quotes and spacing", async () => {
    const r = [await poolsTool(ctxWith(), {})];
    for (const t of ["Pool A and Pool B are open.", "Pool A, Pool B are both open.", "풀 A와 풀 B 모두 열려 있어요.", "**Pool A** is open.", "Pool\u200B A is open.", "Pool A is ‘open’.", "Pool B isn’t open.", "Pool B aren't open.", "The pools are open."]) caught(t, r);
    for (const t of ["Both Pool A and B are open.", "Pool B, like Pool A, is open.", "Pool A is opened.", "Pool A has reopened.", "Pool A is unblocked.", "Pool A is fine to use, it is open again."]) caught(t, r);
    for (const t of ["The pools are on one hook.", "Open a pool and add liquidity.", "Pool B isn’t narrowed.", "Pool A and Pool B are both on the hook; Pool B is open."]) clean(t, r);
  });

  it("allows nothing a tool echoed back from a request it turned away", async () => {
    const away = await whyPoolTool(ctxWith(), { pool: "Pool 7 in 9 seconds" });
    expect(away.ok).toBe(false);
    expect(away.say.join(" ")).not.toContain("9");
    const big = await swapTool(ctxWith(), { amountUsdc: "500" });
    caught("Swap an amount from 0.000001 to 100 test USDC.", [big]);
  });

  it("holds a transaction and the test to what was read", async () => {
    const read = (status: "success" | "reverted", verdict: object | null) => fakeReads({ txRead: { found: true, from: OWNER, to: PLATFORM.guardedSwap, status, block: 11n, gasSpent: 1n, verdict: verdict as never } });
    const cancelled = [await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: read("reverted", { kind: "pool-marked", poolId: A.id, status: 2 }) }), {})];
    clean("거래는 취소됐어요. Pool A는 Narrowed였어요.", cancelled);
    caught("거래는 성공했어요.", cancelled);
    const unsure = [await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: read("reverted", { kind: "not-confirmed", why: "x" }) }), {})];
    caught("Cancelled: the pool changed.", unsure);
    clean("It reverted, and why is not confirmed.", unsure);
    const went = [await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: read("success", null) }), {})];
    clean("It went through.", went);
    caught("It was cancelled.", went);
    const mine = pool(2, { owner: OWNER });
    const fails = [await ownerTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [mine], ownerRead: { preview: { outcome: "FeeTooHigh", retryAt: null, lossBps: 0 }, fillsTrial: true, trialOut: 1n, block: 10n } }) }), { want: "test" })];
    for (const t of ["The test passes now.", "The test will pass now.", "Your pool passes the test now.", "The test is passing.", "You can reopen it now.", "Send the test now and it will open Pool C.", "지금 시험을 통과할 수 있어요.", "지금 다시 열 수 있어요."]) caught(t, fails);
    for (const t of ["The test would not pass now.", "If it passes, PoolGuard opens the pool.", "Only passing the test opens a narrowed pool."]) clean(t, fails);
  });
});
