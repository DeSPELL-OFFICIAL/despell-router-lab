import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Content } from "@ai-sdk/provider";
import type { ToolName, Want } from "./tools";

/*
  A scripted model for this chat, used only where the /hsk chat would use
  its own (HSK_CHAT_STUB_MODEL=1, never on production): it picks a tool from
  a few words, English or Korean, and then repeats the tool's sentences. It
  lets the page and the tests walk every card without an LLM; the page says
  "Scripted model" in that mode.
*/

type Prompt = LanguageModelV4CallOptions["prompt"];

const HEX64 = /0x[0-9a-f]{64}/iu;

/** The tool and input the words ask for; null when none fits. Exported for tests. */
export function intentOf(text: string): { tool: ToolName; input: Record<string, unknown> } | null {
  const t = text.toLowerCase();
  // Another coin, or nothing to do with the platform: no tool, the one-line answer of what it can do.
  if (/비트코인|bitcoin|\bbtc\b|\bsol(?:ana)?\b|도지|doge|\bpoem\b|(?:^|\s)시\s*(?:한\s*편|써|를\s*써)|날씨|weather|주식|stock/u.test(t)) return null;
  const hash = HEX64.exec(text)?.[0];
  const why = /왜|why|how come|이유/u.test(t);
  if (hash || (why && /취소|cancel|revert|되돌려졌|되돌아|fail|실패|거래|trade|swap/u.test(t))) return { tool: "why_tx", input: hash ? { hash } : {} };
  if (why && /막|좁|narrow|block|mark|딱지|풀|pool/u.test(t)) {
    const name = /pool\s*([a-z])\b/iu.exec(text)?.[1] ?? /\b([a-z])\s*풀/iu.exec(text)?.[1];
    return { tool: "why_pool", input: name ? { pool: `Pool ${name.toUpperCase()}` } : {} };
  }
  const amount = /(\d+(?:\.\d+)?)\s*(?:usdc|달러)/iu.exec(text)?.[1];
  if (amount && /swap|바꿔|바꾸|교환|eth|이더/u.test(t)) return { tool: "swap_card", input: { amountUsdc: amount, buyToken: "ETH" } };
  const want = (w: Want) => ({ tool: "my_pool" as const, input: { want: w } });
  if (/다시\s*열|reopen|open (it )?again|테스트|시험|test/u.test(t)) return want("test");
  if (/되돌려|되돌리|set .*back|restore|원래대로/u.test(t)) return want("restore");
  if (/유동성|liquidity/u.test(t)) return want("liquidity");
  if (/수수료|fee/u.test(t) && /올려|올리|raise|10\s*%|인상/u.test(t)) return want("raise");
  if (/풀\s*(을\s*)?열|내\s*풀|my pool|open (a |my )?pool/u.test(t)) return want(/열|open/u.test(t) ? "open" : "where");
  if (/풀|pool|견적|quote/u.test(t)) return { tool: "pools", input: amount ? { amountUsdc: amount } : {} };
  return null;
}

export const SCRIPTED_HELP =
  "I can quote a USDC to ETH swap and open its card, walk your own pool through its path, or say why a pool is marked or a swap was cancelled.";

function lastUserText(prompt: Prompt): string {
  const m = prompt.findLast((p) => p.role === "user");
  if (!m || m.role !== "user") return "";
  return m.content.map((p) => (p.type === "text" ? p.text : "")).join(" ");
}

/** The tool's own sentences, when the last message is a tool's answer. */
function toolSay(prompt: Prompt): string | null {
  const last = prompt[prompt.length - 1];
  if (last?.role !== "tool") return null;
  const part = last.content.findLast((p) => p.type === "tool-result");
  if (!part || part.type !== "tool-result") return null;
  const out = part.output;
  const value = out.type === "json" ? (out.value as { say?: unknown }) : null;
  return Array.isArray(value?.say) ? value.say.join(" ") : "";
}

/** One step: a tool call after the person's words, the tool's sentences after its answer. Exported for tests. */
export function scriptedStep(options: Pick<LanguageModelV4CallOptions, "prompt" | "tools">): LanguageModelV4Content[] {
  const said = toolSay(options.prompt);
  if (said !== null) return said ? [{ type: "text", text: said }] : [];
  const intent = intentOf(lastUserText(options.prompt));
  const open = (options.tools ?? []).map((t) => t.name);
  if (intent && open.includes(intent.tool)) return [{ type: "tool-call", toolCallId: `call_${++counter}`, toolName: intent.tool, input: JSON.stringify(intent.input) }];
  return [{ type: "text", text: SCRIPTED_HELP }];
}

let counter = 0;

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

export function scriptedModel(): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "scripted",
    modelId: "reactive-scripted",
    supportedUrls: {},
    async doGenerate(options) {
      const content = scriptedStep(options);
      const called = content.some((c) => c.type === "tool-call");
      return { content, finishReason: { unified: called ? "tool-calls" : "stop", raw: undefined }, usage: USAGE, warnings: [] };
    },
    async doStream() {
      throw new Error("The scripted model only answers whole.");
    },
  };
}
