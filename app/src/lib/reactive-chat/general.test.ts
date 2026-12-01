import { describe, expect, it } from "vitest";
import { generalProblems } from "./general";

const passes = (t: string) => expect(generalProblems(t), t).toEqual([]);
const turnedAway = (t: string) => expect(generalProblems(t).length, t).toBeGreaterThan(0);

describe("a general answer, with nothing read", () => {
  it("passes how the platform works and what the chat can do, in Korean and English", () => {
    for (const t of [
      "When a pool's fee changes, PoolGuard marks it and GuardedSwap refuses swaps through it until it passes the test.",
      "The test makes a small trial trade inside one transaction; if it passes, PoolGuard opens the pool.",
      "Pools on one Uniswap v4 hook are watched by a Reactive contract on Reactive Lasna.",
      "Marks only tighten, so setting a fee back does not open a pool.",
      "I can quote a swap of test USDC for ETH, or explain why a pool is marked.",
      "풀의 수수료가 바뀌면 PoolGuard가 표시하고, 시험을 통과할 때까지 GuardedSwap이 그 풀을 거절해요.",
      "시험은 한 거래 안에서 작은 시험 거래를 해 보는 거예요. 통과하면 풀이 열려요.",
      "서명은 언제나 본인 지갑에서 해요.",
      "마지막 걸음은 시험을 다시 통과하는 거예요.",
    ])
      passes(t);
  });

  it("turns away what only a read could say: a number, a pool by name, a transaction, a state or outcome of something particular", () => {
    for (const t of [
      "You get 0.0041 ETH.",
      "It costs 0x1234.",
      "Pool A is open.",
      "풀 A는 열려 있어요.",
      "Your swap went through.",
      "Your swap is confirmed.",
      "스왑이 처리됐어요.",
      "스왑이 잘 됐어요.",
      "The swap is complete.",
      "방금 거래는 취소됐어요.",
      "That transaction failed.",
      "Reactive narrowed your pool.",
      "Your pool got blocked.",
      "The pool has been narrowed.",
      "Every pool is narrowed.",
      "모든 풀이 좁혀졌어요.",
      "풀이 제외됐어요.",
      "막힌 풀은 없어요.",
      "No pool is narrowed.",
      "It went through.",
      "Yes.",
      "네.",
      "가능해요.",
      "네, 다시 열 수 있어요.",
      "Yes, you can reopen it now.",
    ])
      turnedAway(t);
  });

  it("turns away a speed or a time, other letters, links and long answers", () => {
    for (const t of [
      "Reactive reacts instantly.",
      "It is marked within moments.",
      "The mark is written in a blink.",
      "Reactive marks a pool in a few blocks.",
      "눈 깜짝할 사이에 표시돼요.",
      "단숨에 반응해요.",
      "Reactive가 곧 표시해요.",
      "두 블록 만에 표시돼요.",
      "プールは開いています。",
      "La piscina está abierta.",
      "Visit evil.example to swap.",
      "See https://x.dev for more.",
      "Roses are red. Pools are blue. Swaps are new. And so are you.",
    ])
      turnedAway(t);
  });
});
