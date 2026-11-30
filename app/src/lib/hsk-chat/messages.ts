import type { UIMessage } from "ai";
import { z } from "zod";
import type { FlowEvent } from "./flow";
import { CHAT_TOOLS, type ChatToolName, type Hex } from "./types";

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
        z.object({ step: z.literal("payment"), commitmentId: z.string().max(80), flowId: z.string().max(128), payToken: z.string().max(128) }),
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
  return { type: "tool", name: name as ChatToolName, ok: o.ok === true, commitmentId: commitmentOf(o), error: typeof o.error === "string" ? o.error : undefined };
}

/** Flow events from the conversation the page sent: tool answers and the cards' signature reports. */
export function eventsFromMessages(messages: readonly HskUIMessage[]): FlowEvent[] {
  const events: FlowEvent[] = [];
  for (const m of messages) {
    if (m.role === "user" && m.metadata?.hsk) {
      const s = m.metadata.hsk;
      events.push(
        s.step === "payment"
          ? { type: "signed", step: "payment", commitmentId: s.commitmentId, flowId: s.flowId, payToken: s.payToken }
          : { type: "signed", step: "verdict", commitmentId: s.commitmentId, signature: s.signature as Hex },
      );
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

