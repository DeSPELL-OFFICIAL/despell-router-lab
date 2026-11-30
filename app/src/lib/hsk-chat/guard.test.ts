import { describe, expect, it } from "vitest";
import { callerAddress, chatLimits, chatModelConfig, createBudget, createChatGate } from "./guard";

describe("/hsk chat guard", () => {
  it("stays closed without a base URL and a key, and never runs the scripted model on production", () => {
    expect(chatModelConfig({})).toEqual({ kind: "off", reason: "LLM not configured" });
    expect(chatModelConfig({ LLM_API_KEY: "k" }).kind).toBe("off");
    expect(chatModelConfig({ LLM_BASE_URL: "http://plain.example/v1", LLM_API_KEY: "k" }).kind).toBe("off");
    expect(chatModelConfig({ LLM_BASE_URL: "https://api.deepinfra.com/v1/openai/", LLM_API_KEY: "k" })).toEqual({
      kind: "llm",
      baseURL: "https://api.deepinfra.com/v1/openai",
      apiKey: "k",
      modelId: "deepseek-ai/DeepSeek-V4.1-Flash",
    });
    expect(chatModelConfig({ HSK_CHAT_STUB_MODEL: "1" }).kind).toBe("stub");
    expect(chatModelConfig({ HSK_CHAT_STUB_MODEL: "1", VERCEL_ENV: "production" }).kind).toBe("off");
  });

  it("caps requests per address and per process each minute", () => {
    let t = 0;
    const take = createChatGate(() => t);
    const limits = { perAddressPerMinute: 2, globalPerMinute: 3 };
    expect([take("a", limits), take("a", limits), take("a", limits)]).toEqual([true, true, false]);
    expect([take("b", limits), take("c", limits)]).toEqual([true, false]);
    t = 60_000;
    expect(take("a", limits)).toBe(true);
  });

  it("reserves before streaming, settles to the real use, and closes once the day's budget is spent", () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const budget = createBudget(() => t);
    const limits = { ...chatLimits({}), dailyBudgetUsd: 0.01 };
    const est = { inputTokens: 10_000, outputTokens: 1_000 }; // 0.003 + 0.0012
    const a = budget.reserve(est, limits);
    const b = budget.reserve(est, limits);
    expect(a && b).toBeTruthy();
    expect(budget.reserve(est, limits)).toBeNull(); // parallel requests see the reservations
    a!({ inputTokens: 1_000, outputTokens: 100 });
    a!({ inputTokens: 1_000_000 }); // settles once
    expect(budget.spent()).toBeCloseTo(0.00042 + 0.0042, 6);
    expect(budget.reserve(est, limits)).not.toBeNull();
    t = Date.parse("2026-12-02T00:00:01Z");
    expect(budget.spent()).toBeGreaterThan(0);
    expect(budget.reserve(est, limits)).not.toBeNull();
    expect(budget.spent()).toBeCloseTo(0.0042, 6);
  });

  it("uses small defaults and ignores nonsense values", () => {
    expect(chatLimits({})).toMatchObject({ perAddressPerMinute: 6, globalPerMinute: 30, maxMessages: 40, maxInputChars: 400, maxTotalChars: 12_000, dailyBudgetUsd: 1 });
    expect(chatLimits({ HSK_CHAT_RPM: "-3", HSK_CHAT_DAILY_BUDGET_USD: "lots" })).toMatchObject({ perAddressPerMinute: 6, dailyBudgetUsd: 1 });
  });

  it("takes the caller's address from the platform's own headers first", () => {
    expect(callerAddress(new Headers({ "x-vercel-forwarded-for": "1.1.1.1", "x-forwarded-for": "9.9.9.9" }))).toBe("1.1.1.1");
    expect(callerAddress(new Headers({ "x-real-ip": "2.2.2.2", "x-forwarded-for": "9.9.9.9" }))).toBe("2.2.2.2");
    expect(callerAddress(new Headers({ "x-forwarded-for": "3.3.3.3, 10.0.0.1" }))).toBe("3.3.3.3");
    expect(callerAddress(new Headers())).toBe("unknown");
  });
});
