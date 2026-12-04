import { describe, expect, it } from "vitest";
import { compose, koAge, langOf, listEn, subject, topic, words } from "./reply";

describe("the server's answer", () => {
  it("answers in Korean when the person wrote Korean, otherwise in English", () => {
    expect(langOf("10 USDC를 ETH로 바꿔줘")).toBe("ko");
    expect(langOf("Swap 10 USDC")).toBe("en");
    expect(langOf("¿Puedo cambiar?")).toBe("en");
  });

  it("puts the Korean particles a name takes after how it is read", () => {
    expect(topic("풀 A")).toBe("풀 A는");
    expect(topic("풀 L")).toBe("풀 L은");
    expect(subject("풀 M")).toBe("풀 M이");
    expect(subject("풀 #27")).toBe("풀 #27이");
    expect(subject("풀 #12")).toBe("풀 #12가");
    expect(listEn(["Pool A", "Pool B", "Pool C"])).toBe("Pool A, Pool B and Pool C");
    expect([koAge(3), koAge(180), koAge(3 * 3600 + 5), koAge(3 * 86_400)]).toEqual(["3초", "3분", "3시간", "3일"]);
  });

  it("makes one answer of several tools: what was found, then why, said once, then one next step, the card's", () => {
    const state = words("Pool A is Narrowed.", "풀 A는 Narrowed예요.", "state:Pool A");
    const a = { reply: { what: [words("Quote.", "견적.")], why: [state], next: words("Sign the card.", "카드에 서명하세요.") }, card: { kind: "swap" } };
    const b = { reply: { what: [words("Pool A was marked.", "풀 A가 표시됐어요.", "state:Pool A")], why: [words("Its fee changed.", "수수료가 바뀌었어요.")], next: words("Ask about the test.", "시험을 물어보세요.") } };
    expect(compose([a, b], "en")).toBe("Quote. Pool A was marked. Its fee changed. Sign the card.");
    expect(compose([b, a], "ko")).toBe("풀 A가 표시됐어요. 견적. 수수료가 바뀌었어요. 카드에 서명하세요.");
  });
});
