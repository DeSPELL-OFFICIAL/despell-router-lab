/*
  The answer a person reads after the tools have read the chain: written
  here, from the values read, in Korean or in English, never by the model.
  Each tool gives what it found, why, and what to do next; when one question
  ran several tools, their parts make one answer: what was found, then why,
  then one next step (the card's, when a card is shown). A part said by two
  tools (the same pool's state, the same quote) is said once.
*/

import type { Card } from "./tools";

export type Lang = "ko" | "en";

/** One sentence in both languages. `key`: the same fact from another tool is said once. */
export type Words = { ko: string; en: string; key?: string };

export type Reply = { what: Words[]; why: Words[]; next: Words | null };

/** Korean when the person wrote Korean; English otherwise. */
export const langOf = (text: string): Lang => (/[가-힣]/u.test(text) ? "ko" : "en");

/* Korean particles after a name follow how its last letter or digit is read: 엘, 알, 엠, 엔, 영, 일, 삼, 육, 칠, 팔 end closed. */
const RIEUL = new Set(["L", "R", "1", "7", "8"]);
const CLOSED = new Set(["M", "N", "0", "3", "6"]);
function closed(name: string): boolean {
  const c = name.trim().slice(-1);
  const code = c.charCodeAt(0) - 0xac00;
  if (code >= 0 && code < 11172) {
    const tail = code % 28;
    return tail !== 0;
  }
  const up = c.toUpperCase();
  return RIEUL.has(up) || CLOSED.has(up);
}
/** 은/는 */
export const topic = (name: string) => `${name}${closed(name) ? "은" : "는"}`;
/** 이/가 */
export const subject = (name: string) => `${name}${closed(name) ? "이" : "가"}`;

/** "Pool A" → "풀 A". */
export const koPool = (name: string) => name.replace(/^pool /iu, "풀 ");

/** Names in a list: "Pool A", "Pool A and Pool B", "Pool A, Pool B and Pool C". */
export function listEn(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
export const listKo = (names: readonly string[]) => names.map(koPool).join(", ");

/** "12초", "3분", "5시간", "2일": the same rounding as `age`. */
export function koAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 120) return `${s}초`;
  if (s < 2 * 3600) return `${Math.floor(s / 60)}분`;
  if (s < 2 * 86_400) return `${Math.floor(s / 3600)}시간`;
  return `${Math.floor(s / 86_400)}일`;
}

export const words = (en: string, ko: string, key?: string): Words => ({ en, ko, ...(key ? { key } : {}) });

/** A question back to the person: said last, in place of a next step that has no card. */
export const ASK_KEY = "ask";

/** One answer from every tool's reply: what was found, why, and one next step. With a swap card, the only quote said is the card's amount. */
export function compose(replies: readonly { reply: Reply; card?: Card }[], lang: Lang): string {
  const seen = new Set<string>();
  const card = replies.findLast((r) => r.card)?.card;
  const once = (w: Words) => {
    const k = w.key ?? w[lang];
    if (card?.kind === "swap" && k.startsWith("quote:") && k !== `quote:${card.amountIn}`) return false;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  const all = replies.flatMap((r) => r.reply.what).filter(once);
  const what = all.filter((w) => w.key !== ASK_KEY);
  const ask = all.filter((w) => w.key === ASK_KEY);
  const why = replies.flatMap((r) => r.reply.why).filter(once);
  const carded = replies.findLast((r) => r.card && r.reply.next)?.reply.next ?? null;
  const next = carded ?? (ask.length > 0 ? null : (replies.findLast((r) => r.reply.next)?.reply.next ?? null));
  return [...what, ...why, ...(next ? [next] : []), ...ask].map((w) => w[lang]).join(" ");
}
