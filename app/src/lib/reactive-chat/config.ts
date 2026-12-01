import { chatLimits, chatModelConfig, type ChatLimits, type ChatModelConfig } from "@/lib/hsk-chat/guard";

/*
  The model and the limits: the /hsk chat's own settings (guard.ts), read
  the same way, so this chat needs no setting of its own. The key is the
  same, so its daily spend is shared: this chat may spend only a part of the
  /hsk chat's daily budget, and keeps its own counters (the route makes its
  own gate and budget).
*/

/** This chat's part of the /hsk chat's daily model budget. */
export const BUDGET_SHARE = 0.5;

export function reactiveLimits(env: Readonly<Record<string, string | undefined>> = process.env): ChatLimits {
  const limits = chatLimits(env);
  return { ...limits, dailyBudgetUsd: limits.dailyBudgetUsd * BUDGET_SHARE };
}

/** The /hsk chat's model setting: an LLM with its key, the scripted model off production with HSK_CHAT_STUB_MODEL=1, or off. */
export const reactiveModelConfig = (env: Readonly<Record<string, string | undefined>> = process.env): ChatModelConfig => chatModelConfig(env);
