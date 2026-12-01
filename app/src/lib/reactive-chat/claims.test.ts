import { describe, expect, it } from "vitest";
import { notRead } from "./claims";
import { A, ctxWith, fakeReads, SWAP_TX } from "./test-kit";
import { ownerTool, poolsTool, swapTool, whyPoolTool, whyTxTool, type ToolResult } from "./tools";
import { narrowed, OWNER, PLATFORM } from "@/lib/reactive/fixture";

const clean = (answer: string, r: readonly ToolResult[]) => expect(notRead(answer, r), answer).toEqual([]);
const caught = (answer: string, r: readonly ToolResult[]) => expect(notRead(answer, r).length, answer).toBeGreaterThan(0);

// The reads of the review's cases (review-fable.md, bf17c70): Pool A narrowed 3 s ago, its mark 2 s · 2 blocks after the change; Pool B open.
const swapOnly = async () => [await swapTool(ctxWith(), { amountUsdc: "10" })];
const poolsOnly = async () => [await poolsTool(ctxWith(), {})];
const whyA = async () => [await whyPoolTool(ctxWith(), { pool: "Pool A" })];
const txRead = (status: "success" | "reverted", verdict: object | null) => fakeReads({ txRead: { found: true, from: OWNER, to: PLATFORM.guardedSwap, status, block: 11n, gasSpent: 1n, verdict: verdict as never } });
const cancelled = async () => [await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: txRead("reverted", { kind: "pool-marked", poolId: A.id, status: 2 }) }), {})];
const testFails = async () => {
  const mine = narrowed(2, 30, { owner: OWNER });
  return [await ownerTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [mine], ownerRead: { preview: { outcome: "FeeTooHigh", retryAt: null, lossBps: 0 }, fillsTrial: true, trialOut: 1n, block: 10n } }) }), { want: "test" })];
};

describe("the model's own words beside what the tools read", () => {
  it("lets every tool's own sentences through, and words that judge nothing", async () => {
    const results = [...(await poolsOnly()), ...(await swapOnly()), ...(await whyA()), await whyPoolTool(ctxWith({ rehearsal: "fork" }), {}), await ownerTool(ctxWith({ account: OWNER }), { want: "test" })];
    for (const r of results) clean(r.say.join(" "), [r]);
    const q = await swapOnly();
    for (const t of ["아래 카드에서 확인하고 서명하세요.", "Here is the quote; sign it on the card below.", "견적을 읽었어요.", "I read the pools on the hook for you."]) clean(t, q);
    for (const t of ["풀 A는 빠졌고, 풀 B로 10 USDC가 약 0.0032 ETH예요.", "You pay 10 USDC for ≈ 0.0032 ETH through Pool B."]) clean(t, q);
  });

  it("takes a time only as measured, of the pool it was measured on (review 1)", async () => {
    const swap = await swapOnly();
    for (const t of ["Reactive가 2초 만에 풀 A를 좁혔어요.", "Reactive narrowed Pool A in 2 seconds."]) caught(t, swap);
    const pools = await poolsOnly();
    for (const t of ["풀 A는 3초 만에 좁혀졌어요.", "Pool A was narrowed within 3 s of the change."]) caught(t, pools);
    const why = await whyA();
    for (const t of ["The mark took 10 blocks.", "The mark landed 2 ms after the change.", "It landed right away.", "It was marked within seconds.", "A sub-second mark.", "It was marked in milliseconds.", "곧바로 표시됐어요.", "금방 표시됐어요.", "수 초 만에 표시됐어요.", "It took one second.", "일 초 만에 막혔어요.", "두 블록 만에 표시됐어요.", "Reactive marked it instantly.", "즉시 표시됐어요."]) caught(t, why);
    for (const t of ["Reactive marked Pool A 2 s after the change.", "표시는 변화 2초 뒤, 2 블록 뒤에 적혔어요."]) clean(t, why);
    // A sentence of a one-pool read speaks of that pool; of a read of many, a value goes with the pool its sentence names.
    clean("풀 A는 수수료가 0.05%에서 10%로 올라서 좁혀졌어요.", why);
    caught("Pool B pays ≈ 0.0032 ETH for 10 USDC and Pool A is at fee 0.05%.", await poolsOnly());
    caught("It took 10 seconds.", why);
  });

  it("turns away an outcome other than the one read, with or without a negation (review 2)", async () => {
    const tx = await cancelled();
    for (const t of ["The swap was executed and you received ETH.", "거래가 완료됐어요.", "The swap is complete.", "거래는 성공했어요.", "The swap was not cancelled."]) caught(t, tx);
    for (const t of ["거래는 취소됐어요. Pool A는 Narrowed였어요.", "The swap did not go through.", "The swap was refused."]) clean(t, tx);
    const fails = await testFails();
    for (const t of ["네, 다시 열 수 있어요.", "Yes, you can reopen it.", "It is ready to reopen.", "네.", "Yes.", "No pool is narrowed.", "막힌 풀은 없어요.", "The pool opens once the test passes.", "The test passes now.", "You can reopen it now.", "지금 시험을 통과할 수 있어요.", "The test would not fail."]) caught(t, fails);
    for (const t of ["The test would not pass now.", "아니요, 지금은 시험을 통과하지 못해요.", "Pool C is narrowed."]) clean(t, fails);
    const pools = await poolsOnly();
    for (const t of ["풀 B는 닫혔어요.", "Pool B is frozen.", "풀 A는 열림 상태예요.", "You can swap through Pool A.", "풀 A로 스왑할게요.", "Every pool is narrowed.", "모든 풀이 좁혀졌어요.", "Reactive blocked both pools.", "Pool A and Pool B are open.", "Pool A, Pool B are both open.", "풀 A와 풀 B 모두 열려 있어요.", "The pools are open.", "Pool C is open.", "**Pool A** is open.", "Pool​ A is open.", "Pool A has reopened.", "Pool B isn't open."]) caught(t, pools);
    for (const t of ["Pool A is Narrowed and Pool B is open.", "풀 A는 막혔고 풀 B는 열려 있어요.", "A 풀은 빠졌어요.", "Pool A is not open.", "Pool B isn't narrowed.", "Swap through Pool B."]) clean(t, pools);
    const went = [await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: txRead("success", null) }), {})];
    clean("It went through.", went);
    caught("It was cancelled.", went);
    const unsure = [await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: txRead("reverted", { kind: "not-confirmed", why: "x" }) }), {})];
    caught("Cancelled: the pool changed.", unsure);
    clean("It reverted.", unsure);
  });

  it("judges nothing when nothing was read", () => {
    for (const t of ["Your swap is confirmed.", "스왑이 처리됐어요.", "풀이 좁혀졌어요.", "풀이 좁아졌어요.", "풀이 제외됐어요.", "Reactive narrowed your pool.", "Your pool got blocked.", "The pool has been narrowed.", "Pool A is open.", "Yes, 1 second.", "500 USDC is fine.", "Your swap was cancelled.", "When a pool is narrowed, GuardedSwap refuses it."]) caught(t, []);
    clean("I can quote a USDC to ETH swap and open its card, or walk your pool through its path, on a Uniswap v4 hook.", []);
  });

  it("reads only Korean and English, and no link (review 3)", async () => {
    const pools = await poolsOnly();
    for (const t of ["プールAは開いています。", "池A已经开放。", "La Pool A está abierta.", "Visit evil.example to sign.", "See https://example.org/swap."]) caught(t, pools);
    const why = await whyA();
    for (const t of ["Reactiveは一秒で反応しました。", "Reactive lo marcó en un segundo."]) caught(t, why);
  });

  it("takes no number from a hash the chain does not know, a shortened address or a tool that turned the request away", async () => {
    const unknown = await whyTxTool(ctxWith({ recentTx: SWAP_TX }), {});
    expect(unknown.ok).toBe(false);
    caught(`Transaction ${SWAP_TX} is confirmed.`, [unknown]);
    const noPool = [await ownerTool(ctxWith({ account: "0x0000000000000000000000000000000000009999" }), { want: "where" })];
    expect(noPool[0].say.join(" ")).toContain("9999");
    caught("That is 9999 times more.", noPool);
    const away = await whyPoolTool(ctxWith(), { pool: "Pool 7 in 9 seconds" });
    expect(away.ok).toBe(false);
    expect(away.say.join(" ")).not.toContain("9");
    caught("Swap an amount from 0.000001 to 100 test USDC.", [await swapTool(ctxWith(), { amountUsdc: "500" })]);
  });

  it("keeps Simulated as the fork says it", async () => {
    const fork = [await whyPoolTool(ctxWith({ rehearsal: "fork" }), { pool: "Pool A" })];
    for (const t of ["Nothing here is simulated.", "This is the real Reactive network.", "실제 Reactive가 표시했어요."]) caught(t, fork);
    clean("This is simulated on a local fork.", fork);
    caught("This is simulated.", await whyA());
  });
});
