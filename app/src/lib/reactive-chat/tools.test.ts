import { describe, expect, it } from "vitest";
import { fresh, OWNER, PLATFORM, pool, T } from "@/lib/reactive/fixture";
import { UNISWAP } from "@/lib/reactive/platform";
import { A, B, BOARD, CHANGE_TX, ctxWith, fakeReads, SWAP_TX } from "./test-kit";
import { DEFAULT_USDC, findNamed, isOurs, ownerTool, poolsTool, swapTool, whyPoolTool, whyTxTool } from "./tools";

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

  it("quote 1 USDC when no amount is named, an amount the testnet pools can fill", async () => {
    expect(DEFAULT_USDC).toBe(1_000_000n);
    const asked: bigint[] = [];
    const base = fakeReads();
    const r = await poolsTool(ctxWith({ reads: { ...base, board: (amountIn) => (asked.push(amountIn), base.board(amountIn)) } }), {});
    expect(asked).toEqual([1_000_000n]);
    expect(r.ok).toBe(true);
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
    expect(text(r)).toContain("The best open pool for 1 USDC is Pool B, ≈ 0.0032 ETH.");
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
    expect(text(r)).toContain("there is a step to do before that one");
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

  it("answer in Korean and English with what was read, why, and the next step", async () => {
    const swap = await swapTool(ctxWith(), { amountUsdc: "10" });
    expect(swap.reply.what.map((w) => w.ko)).toEqual(["Base Sepolia 블록 10 기준으로 10 USDC는 풀 B에서 약 0.0032 ETH가 돼요(수수료 0.05%)."]);
    expect(swap.reply.why[0].ko).toBe("풀 A는 경로에서 뺐어요. 수수료가 바뀌어 3초 전에 PoolGuard가 Narrowed로 표시해서 GuardedSwap이 거절해요.");
    expect(swap.reply.why[0].en).toBe("Pool A is left out of the route: it is Narrowed, marked by PoolGuard 3 s ago after its fee changed, and GuardedSwap refuses it.");
    expect(swap.reply.next?.ko).toContain("아래 카드에서");
    const why = await whyPoolTool(ctxWith(), { pool: "Pool A" });
    const whyKo = [...why.reply.what, ...why.reply.why].map((w) => w.ko).join(" ");
    expect(whyKo).toContain("블록 8에서 수수료가 0.05%에서 10%로 바뀌었고, PoolGuard가 블록 10에 표시를 썼어요. 변화 뒤 2초 · 2블록이 걸렸어요(블록 시각이 초 단위라 1초 안쪽은 알 수 없어요).");
    expect(whyKo).toContain("시험을 통과해야만 열려요");
    expect(why.reply.next?.ko).toContain("다시 열 수 있어?");
    const sim = await whyPoolTool(ctxWith({ rehearsal: "fork" }), { pool: "Pool A" });
    expect(sim.reply.why.map((w) => w.ko).join(" ")).toContain("이건 흉내예요. 이 로컬 포크에는 Reactive 망이 없고");
    // A failed test says why, and the card's next step says what to wait for, in both languages.
    const mine = pool(2, { owner: OWNER, change: 3, lpFee: 500, mark: { status: 2, markedAt: T - 10, change: 3 } });
    const quiet = { preview: { outcome: "NotStable" as const, retryAt: T + 40, lossBps: 0 }, fillsTrial: true, trialOut: 1n, block: 10n };
    const test = await ownerTool(ctxWith({ account: OWNER, reads: fakeReads({ pools: [B, mine], ownerRead: quiet }) }), { want: "test" });
    expect(test.reply.what.map((w) => w.ko)).toContain("지금은 시험이 통과하지 않아요. 가장 새 변화가 아직 너무 최근이에요.");
    expect(test.reply.why.map((w) => w.ko)).toContain("조용한 시간은 40초 뒤에 끝나요.");
    expect(test.reply.next?.ko).toBe(`카드의 다음 걸음은 「시험 다시 통과하기」예요. 조용한 시간이 지나면 같은 시험으로 다시 열려요. 아직은 기다려야 해요. 조용한 시간이 40초 남았어요.`);
    expect(test.reply.next?.en).toContain("Not yet (quiet time: 40 s left).");
  });

  it("say a cancelled swap's outcome, why, the pool's state now and what to do", async () => {
    const reverted = { found: true as const, from: OWNER, to: PLATFORM.guardedSwap, status: "reverted" as const, block: 11n, gasSpent: 1n, verdict: { kind: "pool-marked" as const, poolId: A.id, status: 2 } };
    const r = await whyTxTool(ctxWith({ recentTx: SWAP_TX, reads: fakeReads({ txRead: reverted }) }), {});
    const ko = [...r.reply.what, ...r.reply.why].map((w) => w.ko);
    expect(ko[0]).toBe("그 스왑은 Base Sepolia 블록 11에서 취소됐어요. 바뀐 것은 없고 USDC는 지갑에 그대로 있어요. 네트워크 수수료(0.00000001 ETH 미만)만 쓰였어요.");
    expect(ko[1]).toBe("거래가 돌 때 풀 A는 Narrowed로 표시돼 있어서 GuardedSwap이 거래 안에서 거절했어요(PoolNotOpen).");
    expect(ko.at(-1)).toContain("풀 A는 수수료가 바뀌어 3초 전에 PoolGuard가 Narrowed로 표시해서");
    expect(r.reply.next?.en).toBe("To swap now, say the amount: the card quotes through an open pool.");
    const unsure = await whyTxTool(ctxWith({ reads: fakeReads({ txRead: { ...reverted, verdict: { kind: "not-confirmed", why: "the state it ran on could not be read" } } }) }), { hash: SWAP_TX });
    expect(unsure.reply.what[0].ko).toBe("그 거래는 Base Sepolia 블록 11에서 되돌려졌지만 까닭은 확인되지 않았어요. 그 거래가 돈 상태를 읽지 못했어요.");
    expect(JSON.stringify(unsure.reply)).not.toMatch(/Cancelled|취소/u);
  });
});
