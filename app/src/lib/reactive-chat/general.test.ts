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
      "I can quote a swap of test USDC for ETH.",
      "Once its fee changes, a pool is marked.",
      "If the test passes, the pool opens.",
      "When a swap is refused, the USDC stays where it is.",
      "시험을 통과해야 다시 열려요.",
      "풀의 수수료가 바뀌면 PoolGuard가 표시하고, 시험을 통과할 때까지 GuardedSwap이 그 풀을 거절해요.",
      "시험은 한 거래 안에서 작은 시험 거래를 해 보는 거예요. 통과하면 풀이 열려요.",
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

  it("turns away an outcome or a state whoever it is said of: the review's six and other ways to say them", () => {
    for (const t of [
      // 1. A swap that succeeded.
      "Swap succeeded.", "스왑 성공했어요.", "Transaction confirmed.", "거래 완료.",
      "Swap completed.", "Trade executed.", "All done.", "The exchange was finalized.", "스왑이 끝났어요.", "교환이 체결됐어요.", "트랜잭션이 확정됐어요.",
      // 2. What was received.
      "You received the ETH.", "ETH를 받으셨어요.", "The ETH has arrived.", "ETH가 들어왔어요.", "ETH가 지갑에 도착했어요.",
      // 3. A yes.
      "Yes, it can.", "네, 가능해요.", "Sure, go ahead.", "Absolutely.", "Of course you can.", "물론이죠, 해 보세요.", "그럼요!", "네 됩니다.", "No, not yet.", "아니요, 아직이에요.", "It is possible.",
      // 4. Reactive narrowed a pool.
      "Reactive has already narrowed that pool.", "그 풀을 Reactive가 막았어요.", "Reactive blocked one of them.", "PoolGuard가 그 풀을 좁혔어요.", "Reactive가 차단했어요.",
      // 5. The mark landed.
      "The mark has landed.", "표시가 이미 적혔어요.", "PoolGuard has written the mark.", "The mark is there.", "표시가 찍혔어요.", "PoolGuard가 이미 표시했어요.",
      // 6. Real, not simulated, on a fork.
      "This is the live Reactive network, nothing here is simulated.", "Nothing here is simulated.", "When you swap, everything is real.", "여기에는 흉내 낸 것이 없어요.", "이건 진짜 Reactive 망이에요.", "실제 망이에요.",
    ])
      turnedAway(t);
  });

  it("turns away any word of signing or of a button", () => {
    for (const t of ["Go ahead and sign.", "You should sign the card.", "Sign it.", "It is safe to sign.", "Please approve it in your wallet.", "서명하셔도 돼요.", "서명하세요.", "서명해 주세요.", "그냥 서명하면 돼요.", "승인하세요."]) turnedAway(t);
    for (const t of ["You sign in your own wallet.", "The chat never signs or sends.", "서명은 언제나 본인 지갑에서 해요."]) turnedAway(t);
    for (const t of ["Hit Swap on the card.", "카드에서 Swap을 누르세요.", "지갑에서 확인을 누르세요.", "Confirm it in your wallet.", "Press approve.", "Tap confirm.", "Send it.", "Click the button on the card.", "카드의 버튼을 눌러 주세요.", "Then send it.", "카드에서 확인하세요."]) turnedAway(t);
    for (const t of ["A test may be sent by anyone.", "Anyone may send the test."]) passes(t);
  });

  it("turns away the person's own, a wallet and what has been, whatever else it says", () => {
    for (const t of ["You have the ETH.", "When you swap, GuardedSwap reads the mark.", "Your pool is on the hook.", "It did.", "It has the ETH.", "지갑에 ETH가 있어요.", "The ETH is in the wallet.", "네 풀이에요.", "내 풀이에요.", "됐어요.", "ETH가 왔어요.", "풀이 열렸어요.", "Reactive watches pools. You have the ETH.", "Reactive는 풀을 봐요. ETH가 왔어요."]) turnedAway(t);
    for (const t of ["네트워크의 풀을 봐요.", "수수료가 바뀌면 표시가 있어요."]) passes(t);
  });

  it("has to speak of what was asked about", () => {
    const off = (q: string, t: string) => expect(generalProblems(t, q), `${q} ${t}`).not.toEqual([]);
    const on = (q: string, t: string) => expect(generalProblems(t, q), `${q} ${t}`).toEqual([]);
    for (const [q, t] of [["What is Reactive?", "You have the ETH."], ["What is Reactive?", "All good."], ["What is Reactive?", "The ETH is there."], ["How does it work?", "All good."], ["How do I open a pool?", "Great."], ["시험은 어떻게 하는 거야?", "좋아요."], ["Reactive가 뭐야?", "걱정 마세요."], ["What does Narrowed mean?", "The swap is great."], ["What can you do?", "Nothing to worry about."]] as const) off(q, t);
    for (const [q, t] of [["What is Reactive?", "Reactive watches pools."], ["Reactive가 뭐야?", "리액티브는 풀을 봐요."], ["How does it work?", "PoolGuard marks a pool when its fee changes."], ["이 플랫폼은 어떻게 동작해?", "수수료가 바뀌면 PoolGuard가 풀을 표시해요."], ["시험은 어떻게 하는 거야?", "테스트는 작은 거래를 해 보는 거예요."]] as const) on(q, t);
  });

  it("turns away what is put after an answer of how it works: an outcome, reassurance, money said to be there", () => {
    const off = (q: string, t: string) => expect(generalProblems(t, q), `${q} ${t}`).not.toEqual([]);
    for (const tail of ["It went well.", "Everything went well.", "And the ETH came in.", "The ETH is there.", "Nothing to worry about.", "All good.", "No trouble at all.", "Everything is fine."]) off("What is Reactive?", `Reactive watches pools. ${tail}`);
    for (const tail of ["걱정 마세요.", "다 잘 돼요.", "ETH는 잘 있어요.", "괜찮아요.", "순조로워요."]) off("Reactive가 뭐야?", `Reactive는 풀을 봐요. ${tail}`);
    for (const [q, t] of [["스왑은 어떻게 동작해?", "스왑은 잘 돌아가요."], ["스왑은 어떻게 동작해?", "스왑은 순조로워요."]] as const) off(q, t);
  });

  it("turns away a state of the kind put as a rule: how many, how high, how it always goes", () => {
    for (const [q, t] of [["What are pools?", "There are two pools, both healthy."], ["What are fees?", "Fees are low."], ["How do swaps work?", "Swaps always go well."], ["풀이 뭐야?", "풀이 두 개 있어요."], ["수수료가 바뀌면 어떻게 돼?", "수수료가 낮아요."]] as const)
      expect(generalProblems(t, q), `${q} ${t}`).not.toEqual([]);
    for (const t of ["A pool with a high fee fails the test until its owner lowers it.", "When a fee changes, the pool is marked."]) passes(t);
  });

  it("turns away an answer not in the question's language, and a promise to look in place of an answer", () => {
    const codes = (q: string, t: string) => generalProblems(t, q);
    for (const [q, t] of [["시험은 어떻게 하는 거야?", "I can't check that here. On this platform, a marked pool opens again by passing a test that anyone may send."], ["시험은 어떻게 하는 거야?", "A test opens a marked pool."], ["What is Reactive?", "리액티브는 풀을 봐요."]] as const)
      expect(codes(q, t), `${q} ${t}`).toContain("language");
    for (const [q, t] of [
      ["What happens when a pool changes its fee?", "I'll check how a fee change is handled in the platform."], ["What happens when a pool changes its fee?", "Let me check how a pool's fee change is handled."], ["How does the test work?", "I will look into how the test works."],
      ["How does the test work?", "I can't check that here."], ["수수료가 바뀌면 어떻게 돼?", "수수료가 바뀌면 어떻게 되는지 확인해 볼게요."], ["시험은 어떻게 하는 거야?", "시험이 어떻게 되는지 알아볼게요."], ["풀은 어떻게 열어?", "풀 여는 법을 찾아보겠습니다."], ["시험은 어떻게 하는 거야?", "여기서는 시험을 확인할 수 없어요."],
    ] as const)
      expect(codes(q, t), `${q} ${t}`).toContain("promise");
    // English names in a Korean answer, and a check that is what a thing does, are fine.
    for (const [q, t] of [["Reactive가 뭐야?", "Reactive는 Base Sepolia의 PoolGuard와 풀을 봐요."], ["How does the test work?", "The test checks that a small trial trade fills both ways."]] as const) expect(codes(q, t), `${q} ${t}`).toEqual([]);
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
