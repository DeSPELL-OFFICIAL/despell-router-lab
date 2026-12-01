import { describe, expect, it } from "vitest";
import { createChatGate } from "@/lib/hsk-chat/guard";
import { createWaitClock } from "./wait";

describe("the seconds left after too many messages", () => {
  it("are the seconds until the gate takes the address again", () => {
    let t = 1_000_000;
    const now = () => t;
    const take = createChatGate(now);
    const clock = createWaitClock(now);
    const limits = { perAddressPerMinute: 6, globalPerMinute: 30 };
    const ask = (who: string) => {
      const ok = take(who, limits);
      if (ok) clock.took(who, limits.perAddressPerMinute);
      return ok;
    };
    for (let i = 0; i < 6; i++) {
      expect(ask("a")).toBe(true);
      t += 5_000;
    }
    // The minute began at the first message, 30 s ago.
    expect(ask("a")).toBe(false);
    expect(clock.secondsLeft("a", 6)).toBe(30);
    t += 29_000;
    expect(ask("a")).toBe(false);
    expect(clock.secondsLeft("a", 6)).toBe(1);
    t += 1_000;
    expect(ask("a")).toBe(true);
    // Another address has its own minute.
    expect(clock.secondsLeft("b", 6)).toBe(60);
  });
});
