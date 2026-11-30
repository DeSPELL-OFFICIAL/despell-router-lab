import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import type { ChatModelConfig } from "./guard";

/*
  The chat model. With LLM_BASE_URL and LLM_API_KEY it is the same
  OpenAI-compatible endpoint the DeSpell app uses (DeepInfra). Without them,
  and only when HSK_CHAT_STUB_MODEL=1 off production, it is a scripted model:
  it calls whichever single tool the server opened, with a fixed sentence,
  so the page and the tests can walk the whole flow without an LLM. The page
  labels that mode "Scripted model".
*/

export function makeChatModel(config: Exclude<ChatModelConfig, { kind: "off" }>): LanguageModel {
  if (config.kind === "stub") return scriptedModel();
  const provider = createOpenAICompatible({ name: "deepinfra", baseURL: config.baseURL, apiKey: config.apiKey });
  return provider.chatModel(config.modelId);
}

const LINES: Record<string, string> = {
  seller_offers: "I'll ask three sellers for their promises for that swap.",
  next_seller: "I'll ask the next seller.",
  hsp_pay: "The offers are in and one is picked. The route fee is paid through HSP, so I'm opening the payment card.",
  verify_best_execution: "Payment confirmed. Now I check the promise myself: every route simulated at the same block.",
  verdict: "Here is the verdict from that comparison. You sign it, not me.",
  settle_and_record: "Signature received. Building the settlement and the HashKey Chain record.",
  swap_card: "Last, the swap card for your own wallet.",
};

const WAIT: Record<string, string> = {
  hsp_pay: "Pay the route fee on the payment card. I'll continue once the card confirms it.",
  verdict: "Sign the verdict on its card when you have read it. Nothing settles without your signature.",
  settle_and_record: "That fee is a refund. Swap on the best other route found in the check, or try another seller?",
  swap_card: "That's the whole flow: promise, payment, same-block check, your signed verdict, settlement and record. Nothing moved without your signature.",
};

type PromptMessage = LanguageModelV4CallOptions["prompt"][number];

function lastToolName(prompt: readonly PromptMessage[]): string | null {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i];
    if (m.role === "tool") {
      const part = m.content.findLast((p) => p.type === "tool-result");
      if (part && part.type === "tool-result") return part.toolName;
    }
    if (m.role === "user") return null;
  }
  return null;
}

function lastUserText(prompt: readonly PromptMessage[]): string {
  const m = prompt.findLast((p) => p.role === "user");
  if (!m || m.role !== "user") return "";
  return m.content.map((p) => (p.type === "text" ? p.text : "")).join(" ");
}

let counter = 0;

/** What the scripted model says and calls for one step. Exported for tests. */
export function scriptedStep(options: Pick<LanguageModelV4CallOptions, "prompt" | "tools">): { text: string; call: { toolName: string; input: string } | null } {
  const open = (options.tools ?? []).map((t) => t.name);
  const last = options.prompt[options.prompt.length - 1];
  const fromUser = last?.role === "user";
  // seller_offers is open at the start and again after the flow ends; only a person's request starts a purchase.
  const tool = open.find((n) => n !== "seller_offers") ?? (fromUser && open.includes("seller_offers") ? "seller_offers" : null);
  if (tool) {
    let input = "{}";
    if (tool === "seller_offers") {
      const amount = /(\d+(?:\.\d+)?)\s*USDC/i.exec(lastUserText(options.prompt))?.[1] ?? "5";
      input = JSON.stringify({ sellToken: "USDC", buyToken: "WETH", amount, chainId: 8453 });
    }
    return { text: LINES[tool] ?? "", call: { toolName: tool, input } };
  }
  const prev = lastToolName(options.prompt);
  if (prev && WAIT[prev]) return { text: WAIT[prev], call: null };
  return { text: "Tell me what to buy, for example: swap 4 USDC to WETH on Base. This demo gives WETH, not ETH.", call: null };
}

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

function scriptedModel(): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "scripted",
    modelId: "hsk-scripted",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("The scripted model only streams.");
    },
    async doStream(options) {
      const step = scriptedStep(options);
      const id = `s${++counter}`;
      const parts: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
      if (step.text) parts.push({ type: "text-start", id }, { type: "text-delta", id, delta: step.text }, { type: "text-end", id });
      if (step.call) parts.push({ type: "tool-call", toolCallId: `call_${id}`, toolName: step.call.toolName, input: step.call.input });
      parts.push({ type: "finish", usage: USAGE, finishReason: { unified: step.call ? "tool-calls" : "stop", raw: undefined } });
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      });
      return { stream };
    },
  };
}
