import { describe, expect, it } from "vitest";
import { chatLimits, chatModelConfig, createBudget, createChatGate } from "./guard";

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

  it("closes for the rest of the UTC day once the budget is spent", () => {
    let t = Date.parse("2026-12-01T10:00:00Z");
    const budget = createBudget(() => t);
    const limits = { ...chatLimits({}), dailyBudgetUsd: 0.01 };
    expect(budget.open(limits)).toBe(true);
    budget.add({ inputTokens: 20_000, outputTokens: 5_000 }, limits); // 0.006 + 0.006 USD
    expect(budget.open(limits)).toBe(false);
    t = Date.parse("2026-12-02T00:00:01Z");
    expect(budget.open(limits)).toBe(true);
  });

  it("uses small defaults and ignores nonsense values", () => {
    expect(chatLimits({})).toMatchObject({ perAddressPerMinute: 6, globalPerMinute: 30, maxMessages: 40, maxInputChars: 400, dailyBudgetUsd: 1 });
    expect(chatLimits({ HSK_CHAT_RPM: "-3", HSK_CHAT_DAILY_BUDGET_USD: "lots" })).toMatchObject({ perAddressPerMinute: 6, dailyBudgetUsd: 1 });
  });
});
