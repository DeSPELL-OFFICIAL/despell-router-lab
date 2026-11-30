/*
  Server-only limits for the public /hsk chat. Values come from the
  environment (Vercel or an untracked env file); defaults are small on
  purpose. Counters are per server process: on serverless each instance has
  its own, so the real ceiling is a small multiple of these.

    LLM_BASE_URL, LLM_API_KEY, LLM_MODEL   Same names as the DeSpell app: an
        OpenAI-compatible endpoint (DeepInfra /v1/openai). No base URL or no
        key: the chat is closed ("LLM not configured"), never pointed
        somewhere else.
    HSK_CHAT_STUB_MODEL=1   Local only: a scripted model that walks the flow
        without an LLM, for screenshots and tests. Ignored on Vercel production.
    HSK_CHAT_RPM            Chat requests per minute per address (default 6).
    HSK_CHAT_GLOBAL_RPM     Chat requests per minute for the process (default 30).
    HSK_CHAT_MAX_MESSAGES   Longest conversation, in messages (default 40).
    HSK_CHAT_MAX_INPUT_CHARS  Longest typed message (default 400), for every
        user message in the conversation, not only the last.
    HSK_CHAT_MAX_TOTAL_CHARS  All text in the conversation (default 12000).
    HSK_CHAT_DAILY_BUDGET_USD Model spend per UTC day per process (default 1).
    HSK_LLM_PRICE_IN_PER_M, HSK_LLM_PRICE_OUT_PER_M  USD per million tokens
        (defaults 0.30 and 1.20, DeepSeek V4.1 Flash on DeepInfra).
*/

export const DEFAULT_LLM_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash";

type Env = Readonly<Record<string, string | undefined>>;

export type ChatModelConfig =
  | { kind: "llm"; baseURL: string; apiKey: string; modelId: string }
  | { kind: "stub" }
  | { kind: "off"; reason: string };

export function chatModelConfig(env: Env = process.env): ChatModelConfig {
  const baseURL = env.LLM_BASE_URL?.trim();
  const apiKey = env.LLM_API_KEY?.trim();
  if (baseURL && apiKey) {
    let u: URL;
    try {
      u = new URL(baseURL);
    } catch {
      return { kind: "off", reason: "LLM_BASE_URL is not a URL" };
    }
    if (u.protocol !== "https:") return { kind: "off", reason: "LLM_BASE_URL must be https" };
    return { kind: "llm", baseURL: u.toString().replace(/\/$/, ""), apiKey, modelId: env.LLM_MODEL?.trim() || DEFAULT_LLM_MODEL };
  }
  if (env.HSK_CHAT_STUB_MODEL === "1" && env.VERCEL_ENV !== "production") return { kind: "stub" };
  return { kind: "off", reason: "LLM not configured" };
}

function intEnv(env: Env, name: string, fallback: number, min: number, max: number): number {
  const v = Number(env[name]);
  return Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : fallback;
}
function numEnv(env: Env, name: string, fallback: number, min: number, max: number): number {
  const v = Number(env[name]);
  return env[name]?.trim() && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
}

export type ChatLimits = {
  perAddressPerMinute: number;
  globalPerMinute: number;
  maxMessages: number;
  maxInputChars: number;
  maxTotalChars: number;
  dailyBudgetUsd: number;
  priceInPerM: number;
  priceOutPerM: number;
};

export function chatLimits(env: Env = process.env): ChatLimits {
  return {
    perAddressPerMinute: intEnv(env, "HSK_CHAT_RPM", 6, 1, 600),
    globalPerMinute: intEnv(env, "HSK_CHAT_GLOBAL_RPM", 30, 1, 6000),
    maxMessages: intEnv(env, "HSK_CHAT_MAX_MESSAGES", 40, 4, 400),
    maxInputChars: intEnv(env, "HSK_CHAT_MAX_INPUT_CHARS", 400, 20, 4000),
    maxTotalChars: intEnv(env, "HSK_CHAT_MAX_TOTAL_CHARS", 12_000, 1_000, 200_000),
    dailyBudgetUsd: numEnv(env, "HSK_CHAT_DAILY_BUDGET_USD", 1, 0, 1000),
    priceInPerM: numEnv(env, "HSK_LLM_PRICE_IN_PER_M", 0.3, 0, 100),
    priceOutPerM: numEnv(env, "HSK_LLM_PRICE_OUT_PER_M", 1.2, 0, 100),
  };
}

/** Fixed one-minute windows: one for the whole process and one per caller address. */
export function createChatGate(now: () => number = Date.now) {
  let globalStart = now();
  let globalCount = 0;
  const perAddress = new Map<string, { start: number; count: number }>();
  return function take(address: string, limits: Pick<ChatLimits, "perAddressPerMinute" | "globalPerMinute">): boolean {
    const t = now();
    if (t - globalStart >= 60_000) {
      globalStart = t;
      globalCount = 0;
      for (const [k, v] of perAddress) if (t - v.start >= 60_000) perAddress.delete(k);
    }
    const mine = perAddress.get(address);
    const slot = mine && t - mine.start < 60_000 ? mine : { start: t, count: 0 };
    if (globalCount >= limits.globalPerMinute || slot.count >= limits.perAddressPerMinute) return false;
    globalCount += 1;
    slot.count += 1;
    perAddress.set(address, slot);
    return true;
  };
}

/**
  Model spend per UTC day, in USD, for this process. A request reserves its
  estimated cost before it streams, so parallel requests see each other; when
  the model reports its real use, the reservation is replaced by it. A request
  that never reports (aborted, failed) keeps its reservation.
*/
export function createBudget(now: () => number = Date.now) {
  let day = "";
  let spent = 0;
  const roll = () => {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) {
      day = d;
      spent = 0;
    }
  };
  const cost = (usage: { inputTokens?: number; outputTokens?: number }, limits: Pick<ChatLimits, "priceInPerM" | "priceOutPerM">) =>
    ((usage.inputTokens ?? 0) * limits.priceInPerM + (usage.outputTokens ?? 0) * limits.priceOutPerM) / 1_000_000;
  return {
    /** Reserves `estimate` if today's budget has room. Returns a settle function, or null when the budget is spent. */
    reserve(estimate: { inputTokens: number; outputTokens: number }, limits: Pick<ChatLimits, "dailyBudgetUsd" | "priceInPerM" | "priceOutPerM">) {
      roll();
      const held = cost(estimate, limits);
      if (spent + held > limits.dailyBudgetUsd) return null;
      spent += held;
      const reservedDay = day;
      let settled = false;
      return (usage: { inputTokens?: number; outputTokens?: number }) => {
        if (settled) return;
        settled = true;
        roll();
        if (day === reservedDay) spent += cost(usage, limits) - held;
      };
    },
    spent: () => spent,
  };
}

/**
 * The caller's address from headers the platform sets: Vercel's x-vercel-forwarded-for and x-real-ip first (it
 * overwrites both, so a client cannot choose them), then the first hop of x-forwarded-for (also rewritten on Vercel;
 * only trusted as a last resort, e.g. locally). Unknown callers share one slot; the global limits hold either way.
 */
export function callerAddress(headers: Headers): string {
  const first = (name: string) => headers.get(name)?.split(",")[0]?.trim();
  return first("x-vercel-forwarded-for") || first("x-real-ip") || first("x-forwarded-for") || "unknown";
}
