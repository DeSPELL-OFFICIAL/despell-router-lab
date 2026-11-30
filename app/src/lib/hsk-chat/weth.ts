import type { HskUIMessage } from "./messages";

/*
  The demo buys WETH. A person who asks for ETH has asked for another asset, so
  until they were told and plainly went ahead, the server opens no tool: no card, nothing
  to sign. Read from the conversation's words, never from the model's choice.
*/

const ETH = /\b(eth|ether|ethereum)\b|이더/i;
const WETH = /\bweth\b/i;
/** A question, a refusal or a doubt: never going ahead. */
const UNSURE = /\?|\b(no|nope|not|never|don['’]?t|won['’]?t|cancel|stop|what|why|how|which|maybe|difference)\b|아니|글쎄/i;
/** Going ahead, and nothing else in the message. */
const YES_ONLY = /^\W*(?:(?:yes|yeah|yep|yup|sure|ok|okay|fine|proceed|continue|go ahead|go for it|do it|do that|sounds good|that works|that['’]?s fine|please|thanks|thank you)\W*)+$/i;
const YES_KO = /^\s*(?:네|예|응|그래|좋아)(?:요)?[\s,.!]*(?:그렇게\s*)?(?:해\s*(?:주세요|줘)?|진행해\s*(?:주세요|줘)?)?[\s.!]*$/;
/** WETH named as what they take. */
const TAKES_WETH = /^\W*weth\W*$|\b(yes|ok|okay|sure|fine|works|good|please|instead|swap|buy|get|take|go|use|with)\b/i;

const goesAhead = (text: string) => !UNSURE.test(text) && (YES_ONLY.test(text) || YES_KO.test(text));
const takesWeth = (text: string) => WETH.test(text) && !ETH.test(text) && !UNSURE.test(text) && TAKES_WETH.test(text);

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
    if (ETH.test(text)) {
      pending = true;
      told = false;
    } else if (takesWeth(text) || (told && goesAhead(text))) pending = false;
  }
  return pending;
}
