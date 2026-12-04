/*
  A message the chat could not send, as the page says it. The server's own words when it sent them; the seconds to
  wait when there were too many; and whether the Buttons page is offered beside it: only when the chat cannot answer
  for now (no model, today's budget spent, or no answer at all), not when the message itself was refused.
*/

const BUTTONS_FOR = new Set(["budget_spent", "llm_not_configured"]);

export type ChatError = { message: string; retryAfter: number | null; buttons: boolean };

export function chatError(error: Error): ChatError {
  try {
    const parsed = JSON.parse(error.message) as { error?: unknown; message?: unknown; retryAfter?: unknown };
    const retryAfter = typeof parsed.retryAfter === "number" && parsed.retryAfter > 0 ? parsed.retryAfter : null;
    if (typeof parsed.message === "string" && parsed.message) {
      const message = /[.!?]$/u.test(parsed.message) ? parsed.message : `${parsed.message}.`;
      return { message, retryAfter, buttons: typeof parsed.error === "string" && BUTTONS_FOR.has(parsed.error) };
    }
  } catch {
    // not JSON
  }
  return { message: "The chat did not answer. Try again in a moment.", retryAfter: null, buttons: true };
}
