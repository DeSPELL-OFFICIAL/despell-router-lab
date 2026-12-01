import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Content } from "@ai-sdk/provider";
import { intentOf } from "./intent";

/*
  A scripted model for this chat, used only where the /hsk chat would use
  its own (HSK_CHAT_STUB_MODEL=1, never on production): it picks a tool from
  a few words, English or Korean; the server answers from the tool. It
  lets the page and the tests walk every card without an LLM; the page says
  "Scripted model" in that mode.
*/

type Prompt = LanguageModelV4CallOptions["prompt"];

export const SCRIPTED_HELP =
  "I can quote a USDC to ETH swap and open its card, walk your own pool through its path, or say why a pool is marked or a swap was cancelled.";

function lastUserText(prompt: Prompt): string {
  const m = prompt.findLast((p) => p.role === "user");
  if (!m || m.role !== "user") return "";
  return m.content.map((p) => (p.type === "text" ? p.text : "")).join(" ");
}

/** One step: a tool call from the person's words, or what the chat can do. The server answers from the tool. Exported for tests. */
export function scriptedStep(options: Pick<LanguageModelV4CallOptions, "prompt" | "tools">): LanguageModelV4Content[] {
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
