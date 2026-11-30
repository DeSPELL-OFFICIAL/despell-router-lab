import type { HskUIMessage } from "./messages";

/*
  The demo buys WETH. A person who asks for ETH has asked for another asset, so
  until they were told and answered, the server opens no tool: no card, nothing
  to sign. Read from the conversation's words, never from the model's choice.
*/

const ETH = /\b(eth|ether|ethereum)\b|이더/i;
const WETH = /\bweth\b/i;
const NO = /^\s*(no\b|nope\b|don'?t\b|do not\b|cancel\b|stop\b|아니)/i;

const textOf = (m: HskUIMessage) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ");

export function wethPending(messages: readonly HskUIMessage[]): boolean {
  let pending = false;
  let told = false;
  for (const m of messages) {
    const text = textOf(m);
    if (m.role === "assistant") {
      if (pending && WETH.test(text)) told = true;
      continue;
    }
    // A card's own report is not something the person typed.
    if (m.role !== "user" || m.metadata?.hsk) continue;
    if (WETH.test(text)) pending = false;
    else if (ETH.test(text)) {
      pending = true;
      told = false;
    } else if (pending && told && !NO.test(text)) pending = false;
  }
  return pending;
}
