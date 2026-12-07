import type { General } from "@/lib/reactive-chat/server";

/** The line under an answer that read nothing from the chain: whose words it is, and why. */
export function generalLine(general: General): string {
  if (!general.replaced) return "Not read from the chain: a general answer from the model.";
  // The model said nothing: no words of its own were set aside.
  if (general.reasons?.length === 1 && general.reasons[0] === "no-answer") return "Not read from the chain: the model gave no answer, and this is the chat's own line.";
  return "Not read from the chain: the model's words were set aside, and this is the chat's own line.";
}
