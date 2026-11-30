/*
  Error text the relay writes to logs, the ledger and answers.

  viem errors span many lines and carry the RPC URL (which may hold a key in
  its path) and the request body. Only the first line of the short message is
  kept, URLs are blanked, and the text is cut at 200 characters.
*/

import { untrusted, type Untrusted } from "../src/units.ts";

const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"'<>]+/giu;

export function safeErrorText(error: unknown, max = 200): string {
  const raw =
    error instanceof Error
      ? ((error as { shortMessage?: unknown }).shortMessage as string | undefined) ?? error.message
      : typeof error === "string"
        ? error
        : "unknown error";
  const firstLine = String(raw).split("\n")[0] ?? "";
  return firstLine.replace(URL_PATTERN, "<url>").slice(0, max);
}

/**
  Free text from HSP (an error message, a status reason), as it goes into an answer: control characters blanked,
  cut at 200 characters, wrapped as `{ untrusted_text }`. The app shows it and never reads it as instructions.
*/
export function untrustedText(value: unknown): Untrusted | null {
  if (typeof value !== "string") return null;
  const text = untrusted(value).untrusted_text.trim();
  return text ? { untrusted_text: text } : null;
}
