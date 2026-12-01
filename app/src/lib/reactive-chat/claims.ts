import { valuesIn, VALUE_MARK, type Value } from "./numbers";
import type { Facts, ToolResult } from "./tools";

/*
  The check on the model's own words before they are shown. The judgements
  (a pool's state, a swap's or the test's outcome, how long a mark took) are
  the server's sentences, always in the answer (server.ts): the model's words
  never stand in for them. Words that say nothing checkable pass as they are.
  Words with a number, an address, a hash, a link, a judgement, a time, or
  letters other than Korean and English pass only where they agree with what
  the tools read in this answer. A negated judgement must agree the other way
  round ("Pool A is not open" of a narrowed pool); two negations, a bare "yes"
  or "no", a judgement of a pool not read, or a speed with no measured value
  do not pass at all. What
  it wrongly turns away costs a phrasing, never a fact: the tools' sentences
  are shown instead.
*/

export type PoolState = Facts["pools"][string];

/** One way to write the same words: no zero-width or markdown marks, plain quotes, NFKC digits and letters. */
export function plain(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[​-‏⁠﻿­]/gu, "")
    .replace(/[‘’ʼ′]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/\.\.\./gu, "…")
    .replace(/[*_`~]+/gu, "");
}

/** "Pool A", "pool #3", "풀 A", "A 풀": a capital letter or a number, so "pools" or "a pool" is no name. */
const POOL = /\b[Pp]ool\s*#\s*(\d{1,4})\b|\b[Pp]ool\s+(\d{1,4})\b|\b[Pp]ool\s+([A-Z])(?![A-Za-z])|풀\s*([A-Za-z])(?![A-Za-z])|(?<![A-Za-z])([A-Z])\s*풀/gu;
const poolKey = (m: RegExpMatchArray) => {
  const n = m.slice(1).find((g) => g !== undefined)!;
  return /^\d+$/u.test(n) ? `Pool #${n}` : `Pool ${n.toUpperCase()}`;
};
/** "Pool A and B", "Pool A, B or C": every letter is a pool. */
const expandLists = (text: string) =>
  text.replace(/\b([Pp]ool)\s+([A-Z])((?:\s*(?:,|and|or|&|와|과|랑)\s*[A-Z](?![A-Za-z]))+)/gu, (_m, word: string, first: string, rest: string) =>
    `${word} ${first}${rest.replace(/([A-Z])(?![A-Za-z])/gu, `${word} $1`)}`,
  );

/* What a stretch of words judges. Each kind holds only where the reads agree. */
type Kind = "open" | "closed" | "route" | "went" | "cancelled" | "stopped" | "passes" | "sim" | "real";
const KINDS: readonly [Kind, RegExp][] = [
  ["open", /\b(?:open|opens|opened|reopened|unblocked|unmarked|available|swappable|usable|best|in the route|on the route)\b|열려|열린|열렸|열림|열리|정상|이용\s*가능|사용\s*가능|가장\s*좋|최적|경로에\s*(?:있|들어|포함)/iu],
  ["closed", /\b(?:narrow(?:ed|s)?|block(?:ed|s)?|closed?|closes|frozen|freezes?|marked|left out|excluded|paused|halted|disabled|restricted|locked|shut|suspended|unavailable|skipped)\b|(?<![가-힣])(?:막|좁|닫|멈)|제외|빠졌|빠져|빠지|빠진|차단|동결|정지|배제/iu],
  ["route", /\b(?:through|via|using)\s+(?:pool\b|\uE004)|\uE004\s*(?:으로|로|를\s*통해|을\s*통해|를\s*거쳐|을\s*거쳐)(?![가-힣])|\uE004\s*(?:경유)/iu],
  ["went", /\b(?:went through|goes through|go through|succeed\w*|success\w*|executed?|completed?|confirmed|done|filled|processed|settled|received|finished)\b|성공|체결|완료|처리[됐되]|확정|받았|들어왔|실행[됐되]|끝났/iu],
  ["cancelled", /\b(?:cancel(?:l)?ed|cancel(?:l)?ation|refus(?:ed|es)|reject(?:ed|s)?|denied)\b|취소|거절|거부/iu],
  ["stopped", /\b(?:revert(?:ed|s)?|fail(?:ed|s|ure)?|aborted|bounced)\b|실패|되돌려졌|되돌아갔|무산/iu],
  ["passes", /\b(?:pass(?:es|ed|ing)?|ready|reopen|reopens|reopening)\b|통과|다시\s*열/iu],
  ["sim", /\bsimulat\w*|흉내|시뮬|모의/iu],
  ["real", /\b(?:real|actual|mainnet|production)\b|실제|진짜|메인넷/iu],
];
/** Opening a new pool is something to do, not a pool's state. */
const OPEN_ACTION = /\bopen(?:s|ing)?\s+(?:a|your|my|one|the|their|its)\s+(?:own\s+|new\s+)?(?:pool|card|wallet|position)\b|\bopen one\b|풀을?\s*(?:새로\s*)?(?:열어|열고|열기|열면|열려면|여는|열 수)/giu;
const NEG = /\b(?:not|no|never|none|nothing|neither|nor|without|cannot|isn't|aren't|wasn't|weren't|didn't|doesn't|don't|hasn't|haven't|hadn't|couldn't|wouldn't|shouldn't|won't|can't)\b|n't\b|않|안\s|못|없|아니|아닌/iu;
const YES_NO = /\b(?:yes|yeah|yep|sure|of course|correct|nope|no)\b|(?:^|[\s"'(])(?:네|예|응|물론|아니요|아뇨|맞아요)(?=[\s,.!?]|$)/iu;
/** A speed, or a time written as words: never measured, so never said. */
const TIMED: readonly RegExp[] = [
  /\b(?:instant(?:ly|aneous(?:ly)?)?|immediately|right away|at once|quick(?:ly)?|fast(?:er|est)?|rapid(?:ly)?|soon|promptly|sub-?second|milli-?seconds?|real[- ]time|in no time|seconds?|minutes?|hours?|blocks? (?:later|after)|within)\b/iu,
  /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|hundred|thousand|half|few|several|couple)\b/iu,
  /(?<![가-힣])곧|금방|즉시|순식간|빠르게|빨리|신속|실시간|밀리초|초\s*(?:만에|안에|내|뒤|후)|바로\s*(?:반응|막|좁|표시|마크|딱지|적|처리|됐|되)/u,
  /(?:^|[^가-힣])(?:일|이|삼|사|오|육|칠|팔|구|십|백|천|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|몇|수|반)\s*(?:초|분|시간|블록|퍼센트|이더|달러)/u,
];
const LINK = /\bhttps?:|\bwww\.|\b[a-z0-9-]+\.(?:com|io|xyz|org|net|example|app|dev|co|ai|me|link|ly)\b/iu;
/** Letters other than Korean and English: the check reads only those two. */
const OTHER_LETTERS = /[^\p{Script=Latin}\p{Script=Hangul}\P{L}]|[À-ɏḀ-ỿ]/u;

const isOpen = (s: PoolState) => s === "Open" || s === "Small cap";

/** `keys`, in this order, inside `of`. */
function inOrder(keys: readonly string[], of: readonly string[]): boolean {
  let i = 0;
  for (const k of of) if (i < keys.length && keys[i] === k) i++;
  return i === keys.length;
}

type Evidence = { keys: string[]; pools: string[] };
type Read = { facts: Facts; evidence: Evidence[]; simulated: boolean };

/** A clause's words to judge: values and pool names out (a pool is \uE004), opening a new pool is no state. */
function wordsOf(text: string): string {
  return valuesIn(text.replace(POOL, " \uE004 ")).rest.replace(VALUE_MARK, " ").replace(OPEN_ACTION, " create ");
}
const judges = (text: string) => KINDS.some(([, re]) => re.test(wordsOf(text)));

/**
  A sentence's clauses, each with the pools it names. A stretch that judges nothing belongs with the next ("Pool A, Pool B are
  open"); a clause naming no pool takes the pools of the one before (or after).
*/
function clauses(sentence: string): { text: string; pools: string[] }[] {
  const parts = sentence.split(/,\s*|;\s*|:\s+|\s+(?:and|but|while|so|because)\s+|(?<=[가-힣](?:고|며|지만|는데|어서|아서|해서|서|면서|니까))\s+/u).filter((p) => p.trim());
  const merged: string[] = [];
  let held = "";
  for (const p of parts) {
    const whole = held ? `${held}, ${p}` : p;
    if (judges(p)) {
      merged.push(whole);
      held = "";
    } else held = whole;
  }
  if (held) merged.push(held);
  const out = merged.map((text) => ({ text, pools: [...text.matchAll(POOL)].map(poolKey) }));
  for (let i = 0; i < out.length; i++) if (out[i].pools.length === 0) out[i].pools = out[i - 1]?.pools ?? [];
  for (let i = out.length - 1; i >= 0; i--) if (out[i].pools.length === 0) out[i].pools = out[i + 1]?.pools ?? [];
  return out;
}

/** Whether a judgement agrees with the reads; `negated`: whether its opposite does ("not open" of a narrowed pool). */
function kindHolds(kind: Kind, clause: string, pools: readonly string[], read: Read, negated: boolean): boolean {
  const { facts } = read;
  const named = pools.length > 0;
  const of = named ? pools.map((p) => facts.pools[p]) : Object.values(facts.pools);
  const all = (fits: (s: PoolState) => boolean) => of.length > 0 && of.every((s) => s !== undefined && fits(s));
  const test = /\btest\b|시험|테스트/iu.test(clause);
  if (negated) {
    switch (kind) {
      case "open":
      case "route":
        return all((s) => !isOpen(s));
      case "closed":
        return all(isOpen);
      case "went":
        return facts.tx === "cancelled" || facts.tx === "reverted";
      case "cancelled":
      case "stopped":
        return test ? facts.test === "passes" : facts.tx === "success";
      case "passes":
        return facts.test === "fails";
      case "sim":
        return false;
      case "real":
        return read.simulated;
    }
  }
  switch (kind) {
    case "open":
      return all(isOpen);
    case "route":
      return named && all(isOpen);
    case "closed":
      return all((s) => !isOpen(s));
    case "went":
      return facts.tx === "success";
    case "cancelled":
      if (facts.tx !== undefined) return facts.tx === "cancelled";
      return named && all((s) => !isOpen(s));
    case "stopped":
      if (facts.tx === "cancelled" || facts.tx === "reverted") return true;
      if (test) return facts.test === "fails";
      return facts.tx === undefined && named && all((s) => !isOpen(s));
    case "passes":
      return facts.test === "passes";
    case "sim":
      return read.simulated;
    case "real":
      return !read.simulated;
  }
}

function clauseProblems(text: string, pools: readonly string[], read: Read): string[] {
  const bad: string[] = [];
  const at = text.trim();
  const { values, odd } = valuesIn(text.replace(POOL, " "));
  if (odd) bad.push(`a number of nothing read: ${at}`);
  const words = wordsOf(text);
  const kinds = KINDS.filter(([, re]) => re.test(words)).map(([k]) => k);
  // "No, ..." answers; the negation counted is the one inside the clause.
  const negations = [...words.replace(/^\s*(?:(?:no|nope)\b\s*[,.!]|(?:아니요|아뇨)(?![가-힣])\s*[,.!]?)/iu, " ").matchAll(new RegExp(NEG.source, "giu"))].length;
  if (kinds.length > 0 && negations > 1) bad.push(`two negations: ${at}`);
  else for (const kind of kinds) if (!kindHolds(kind, words, pools, read, negations === 1)) bad.push(`${kind}: ${at}`);
  for (const re of TIMED) {
    const m = re.exec(words);
    if (m) bad.push(`a time not measured: ${m[0].trim()}`);
  }
  // Only a measured time, of the pool it was measured on.
  const took = read.facts.took;
  for (const v of values.filter((x) => x.kind === "dur")) if (!took?.keys.includes(v.key) || pools.some((p) => p !== took.pool)) bad.push(`a time not measured: ${v.key}`);
  const keys = values.filter((v: Value) => v.kind !== "dur").map((v) => v.key);
  if (keys.length > 0 && !read.evidence.some((e) => inOrder(keys, e.keys) && pools.every((p) => e.pools.includes(p)))) bad.push(`not read: ${keys.join(" ")}`);
  return bad;
}

/** Everything in the answer the tools did not read; empty when it is clean. */
export function notRead(answer: string, results: readonly ToolResult[]): string[] {
  // Only what was read: a tool that turned the request away read nothing, and may echo the model's own input.
  const ok = results.filter((r) => r.ok);
  const said = ok.flatMap((r) => r.say.map(plain));
  let rest = plain(answer);
  // A tool's sentence repeated as it is needs no further reading.
  for (const s of [...said].sort((a, b) => b.length - a.length)) rest = rest.split(s).join("\n");
  rest = rest.replace(/uniswap\s+v4/giu, "Uniswap");
  const facts: Facts = { pools: {} };
  for (const r of ok) {
    Object.assign(facts.pools, r.facts?.pools ?? {});
    if (r.facts?.tx) facts.tx = r.facts.tx;
    if (r.facts?.test) facts.test = r.facts.test;
    if (r.facts?.took) facts.took = r.facts.took;
  }
  // A tool that read one pool speaks of it even where a sentence does not name it ("The change: fee 0.05% → 10%").
  const evidence = ok.flatMap((r) => {
    const only = Object.keys(r.facts?.pools ?? {});
    return r.say.map(plain).map((s): Evidence => {
      const named = [...expandLists(s).matchAll(POOL)].map(poolKey);
      return {
        pools: named.length === 0 && only.length === 1 ? only : named,
        keys: valuesIn(s.replace(/uniswap\s+v4/giu, "Uniswap").replace(POOL, " ")).values.filter((v) => v.kind !== "dur").map((v) => v.key),
      };
    });
  });
  const read: Read = { facts, evidence, simulated: ok.some((r) => r.simulated) };

  const bad: string[] = [];
  if (OTHER_LETTERS.test(rest)) bad.push("letters other than Korean and English");
  if (LINK.test(rest)) bad.push("a link");
  for (const sentence of expandLists(rest).split(/(?<=[.!?。])\s+|\n+/u)) {
    if (!/[\p{L}\p{N}]/u.test(sentence)) continue;
    const parts = clauses(sentence);
    for (const p of parts) bad.push(...clauseProblems(p.text, p.pools, read));
    for (const p of parts) for (const pool of p.pools) if (!facts.pools[pool]) bad.push(pool);
    // A bare yes or no answers a judgement: only with one said in the same sentence, and every one of them holding.
    if (YES_NO.test(sentence) && !parts.some((p) => judges(p.text))) bad.push(`yes or no: ${sentence.trim()}`);
  }
  return [...new Set(bad)];
}

/** Sentences of the model's words: more than one with nothing read is more than "what the chat can do". */
export const sentencesOf = (text: string) => plain(text).split(/(?<=[.!?。])\s+|\n+/u).filter((s) => /[\p{L}\p{N}]/u.test(s)).length;
