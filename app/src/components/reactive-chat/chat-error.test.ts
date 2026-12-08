import { describe, expect, it } from "vitest";
import { chatError } from "./chat-error";

const sent = (body: object) => new Error(JSON.stringify(body));

describe("a message the chat could not send", () => {
  it("offers the Buttons page when the chat cannot answer for now, and the words do not name it twice", () => {
    const spent = chatError(sent({ error: "budget_spent", message: "Today's budget for the model is used up. Try again tomorrow (UTC)." }));
    expect(spent).toEqual({ message: "Today's budget for the model is used up. Try again tomorrow (UTC).", retryAfter: null, buttons: true });
    expect(chatError(sent({ ok: false, error: "llm_not_configured", message: "LLM not configured" }))).toEqual({ message: "LLM not configured.", retryAfter: null, buttons: true });
    const none = chatError(new Error("fetch failed"));
    expect(none).toEqual({ message: "The chat did not answer. Try again in a moment.", retryAfter: null, buttons: true });
    for (const e of [spent, none]) expect(e.message).not.toMatch(/buttons/iu);
  });

  it("does not offer it when the message itself was refused or there were too many", () => {
    for (const body of [
      { error: "too_large", message: "This conversation is too long. Start a new one." },
      { error: "conversation_too_long", message: "This conversation is at its length limit. Start a new one." },
      { error: "message_too_long", message: "Keep a message under 400 characters." },
      { error: "bad_request", message: "The chat request is malformed." },
      { error: "bad_messages", message: "The chat messages are malformed." },
    ]) expect(chatError(sent(body)), body.error).toEqual({ message: body.message, retryAfter: null, buttons: false });
    expect(chatError(sent({ error: "rate_limited", message: "Too many messages just now. Try again in 42 s.", retryAfter: 42 }))).toEqual({ message: "Too many messages just now. Try again in 42 s.", retryAfter: 42, buttons: false });
  });
});
