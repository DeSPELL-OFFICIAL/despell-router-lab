import type { UIMessage } from "ai";
import { z } from "zod";
import { refundChoice, type FlowEvent } from "./flow";
import { MAX_TOKEN_CHARS } from "./state";
import { CHAT_TOOLS, type ChatToolName, type Hex, type VerdictKind } from "./types";

/*
  The chat's message shape, shared by the server and the page: the cards
  report the person's signatures as message metadata (never as text the
  model writes), and both sides read the flow from the same events.
*/

/** 65 bytes from an account; contract wallets (ERC-1271) may return longer ones. The tools check either kind. */
const HEX_SIG = /^0x(?:[0-9a-fA-F]{2}){65,4096}$/;

export const hskMetadataSchema = z
  .object({
    hsk: z
      .discriminatedUnion("step", [
        // The card's latest payment state (state.p, from its own steps) rides along so the server can check the payment.
        z.object({
          step: z.literal("payment"),
          commitmentId: z.string().max(80),
          flowId: z.string().max(128),
          state: z.record(z.string(), z.string().max(MAX_TOKEN_CHARS)),
          // The amount signed and paid, for the page's own check of the split. The server takes it from the state.
          amountRaw: z.string().regex(/^\d{1,78}$/).optional(),
        }),
        z.object({ step: z.literal("verdict"), commitmentId: z.string().max(80), signature: z.string().regex(HEX_SIG) }),
      ])
      .optional(),
  })
  .optional();

export type HskMessageMetadata = z.infer<typeof hskMetadataSchema>;
export type HskUIMessage = UIMessage<HskMessageMetadata>;

export function commitmentOf(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const o = output as Record<string, unknown>;
  if (typeof o.commitmentId === "string") return o.commitmentId;
  const card = o.card as Record<string, unknown> | undefined;
  return card && typeof card.commitmentId === "string" ? card.commitmentId : null;
}

export function toolEvent(name: string, output: unknown): FlowEvent | null {
  if (!(CHAT_TOOLS as readonly string[]).includes(name) || !output || typeof output !== "object") return null;
  const o = output as Record<string, unknown>;
  const verdict = (o.card as { verdict?: unknown } | undefined)?.verdict;
  return {
    type: "tool",
    name: name as ChatToolName,
    ok: o.ok === true,
    commitmentId: commitmentOf(o),
    error: typeof o.error === "string" ? o.error : undefined,
    ...(name === "verdict" && (verdict === "buy" || verdict === "partial" || verdict === "refund") ? { verdict: verdict as VerdictKind } : {}),
  };
}

/** Flow events from the conversation the page sent: tool answers and the cards' signature reports. */
export function eventsFromMessages(messages: readonly HskUIMessage[]): FlowEvent[] {
  const events: FlowEvent[] = [];
  for (const m of messages) {
    if (m.role === "user" && m.metadata?.hsk) {
      const s = m.metadata.hsk;
      events.push(
        s.step === "payment"
          ? { type: "signed", step: "payment", commitmentId: s.commitmentId, flowId: s.flowId }
          : { type: "signed", step: "verdict", commitmentId: s.commitmentId, signature: s.signature as Hex },
      );
    }
    // Typed words only: a card's report is not something the person said.
    if (m.role === "user" && !m.metadata?.hsk) {
      const choice = refundChoice(m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" "));
      if (choice) events.push({ type: "choice", choice });
    }
    if (m.role !== "assistant") continue;
    for (const p of m.parts) {
      if (!p.type.startsWith("tool-")) continue;
      const part = p as { type: string; state?: string; output?: unknown };
      if (part.state !== "output-available") continue;
      const e = toolEvent(part.type.slice(5), part.output);
      if (e) events.push(e);
    }
  }
  return events;
}

/**
 * Drops the parts of a tool call the model made to a name outside the chat's own tools (the SDK keeps it as a
 * `dynamic-tool` error part, or a `tool-<name>` part). They carry nothing for the cards or the flow, and left in, they
 * would make every later request malformed. Works on the raw JSON the page sends, before validation; an assistant
 * message left with no parts is dropped.
 */
export function dropStrayToolParts<T>(messages: readonly T[]): T[] {
  const out: T[] = [];
  for (const m of messages) {
    const msg = m as { role?: unknown; parts?: unknown };
    if (msg?.role !== "assistant" || !Array.isArray(msg.parts)) {
      out.push(m);
      continue;
    }
    const parts = msg.parts.filter((p: unknown) => {
      const type = (p as { type?: unknown } | null)?.type;
      if (type === "dynamic-tool") return false;
      return !(typeof type === "string" && type.startsWith("tool-") && !(CHAT_TOOLS as readonly string[]).includes(type.slice(5)));
    });
    if (parts.length > 0) out.push({ ...(m as object), parts } as T);
  }
  return out;
}
