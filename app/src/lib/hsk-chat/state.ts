/*
  The tools keep no flow state between calls (hsk/README.md, "State"). Each
  answer hands back signed tokens for the slots it changed: c commitment,
  k comparison, p payment, v verdict. The chat keeps them per commitment
  (newer replaces older) and sends the whole set back as args.state with the
  next call for that commitment, whether a model tool or a card's step.

  The tokens never reach the model: the model sees only modelView's short
  status, and the server fills args.state itself. The tools check every token's
  signature, so a token the page altered or invented is refused there; this
  module only keeps their shape sane (known slots, printable strings, bounded size).
*/

export const STATE_SLOTS = ["c", "k", "p", "v"] as const;
export type StateSlot = (typeof STATE_SLOTS)[number];
export type HskState = Partial<Record<StateSlot, string>>;

/** One token's size limit: c is at most 40 KB once deflated and base64url-encoded, with room to spare. */
export const MAX_TOKEN_CHARS = 64 * 1024;
const TOKEN = /^[\x21-\x7e]+$/;

/** The known slots of `value` whose tokens look like tokens; everything else is dropped. */
export function readState(value: unknown): HskState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const v = value as Record<string, unknown>;
  const out: HskState = {};
  for (const slot of STATE_SLOTS) {
    const t = v[slot];
    if (typeof t === "string" && t.length > 0 && t.length <= MAX_TOKEN_CHARS && TOKEN.test(t)) out[slot] = t;
  }
  return out;
}

export function mergeState(base: HskState | undefined, update: unknown): HskState {
  return { ...(base ?? {}), ...readState(update) };
}

type MessageLike = { role: string; parts: ReadonlyArray<unknown>; metadata?: unknown };

/**
 * Every commitment's state, in conversation order: the tool answers the server streamed (output.state, tied to
 * output.commitmentId), and the state a card reported with its message (metadata.hsk.state, after the card's own
 * steps changed p).
 */
export function statesFromMessages(messages: readonly MessageLike[]): Map<string, HskState> {
  const states = new Map<string, HskState>();
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const part of m.parts) {
        const p = part as { type?: unknown; state?: unknown; output?: { ok?: unknown; commitmentId?: unknown; state?: unknown } };
        if (typeof p.type !== "string" || !p.type.startsWith("tool-") || p.state !== "output-available") continue;
        const out = p.output;
        if (!out || out.ok !== true || typeof out.commitmentId !== "string" || out.state === undefined) continue;
        states.set(out.commitmentId, mergeState(states.get(out.commitmentId), out.state));
      }
    }
    if (m.role === "user") {
      const hsk = (m.metadata as { hsk?: { commitmentId?: unknown; state?: unknown } } | undefined)?.hsk;
      if (hsk && typeof hsk.commitmentId === "string" && hsk.state !== undefined) {
        states.set(hsk.commitmentId, mergeState(states.get(hsk.commitmentId), hsk.state));
      }
    }
  }
  return states;
}
