import { madeUp, allowedFrom } from "./numbers";
import type { Facts, ToolResult } from "./tools";

/*
  The check on the model's answer before it is shown. Digits and hex values
  are held against the tools' sentences (numbers.ts). This file adds what
  digits alone do not say: the unit a number is in ("1 s" is not "change 1"),
  numbers written as words, and states: a pool's, a transaction's, the test's.
  Sources are only what the tools read in this answer: not the person's
  words, not our instructions. It is strict on purpose. What it wrongly turns
  away costs nothing, since the tools' own sentences are shown instead.
*/

export type PoolState = Facts["pools"][string];

/** Number then unit, one name per unit. */
const UNITS: readonly [string, RegExp][] = [
  ["s", /(\d[\d.,]*)\s*(?:초|seconds?\b|secs?\b|s\b)/giu],
  ["min", /(\d[\d.,]*)\s*(?:분|minutes?\b|mins?\b)/giu],
  ["h", /(\d[\d.,]*)\s*(?:시간|hours?\b|hrs?\b|h\b)/giu],
  ["%", /(\d[\d.,]*)\s*(?:%|퍼센트|percent\b)/giu],
  ["eth", /(\d[\d.,]*)\s*(?:W?ETH\b|이더)/giu],
  ["usdc", /(\d[\d.,]*)\s*(?:USDC\b|달러)/giu],
];
const trim = (n: string) => n.replace(/[.,]+$/u, "").replace(/,(?=\d{3})/gu, "").replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "");
function withUnits(text: string): Set<string> {
  const out = new Set<string>();
  for (const [unit, re] of UNITS) for (const m of text.matchAll(re)) out.add(`${trim(m[1])} ${unit}`);
  return out;
}

/** A number written as a word before a unit, or a time claimed without a number. No tool writes one of these. */
const WORDED: readonly RegExp[] = [
  /\ban?\s+(?:few\s+|couple\s+of\s+|half\s+)?(?:seconds?|minutes?|hours?|blocks?)\b/iu,
  /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|hundred|thousand|half|few|several|couple of|under a|about a)\s+(?:of\s+)?(?:a\s+)?(?:seconds?|minutes?|hours?|blocks?|percent|USDC|ETH)\b/iu,
  /\b(?:instant(?:ly)?|immediately|real[- ]time)\b/iu,
  /(?:^|[^가-힣])(?:일|이|삼|사|오|육|칠|팔|구|십|십오|이십|삼십|육십|백|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|몇|반)\s*(?:초|퍼센트|이더)/u,
  /(?:^|[^가-힣])(?:한|두|세|네|다섯|여섯|열|몇|십)\s*(?:분|시간|블록)(?:\s*(?:만에|뒤|후|안에|전|정도|걸))/u,
  /즉시|실시간|순식간/u,
];

/** "Pool A", "pool #3", "풀 A", "A 풀": a capital letter or a number, so "pools" or "a pool" is no name. */
const POOL = /\b[Pp]ool\s+([A-Z])\b|\b[Pp]ool\s*#\s*(\d{1,4})\b|\b[Pp]ool\s+(\d{1,4})\b|풀\s*([A-Za-z])(?![A-Za-z])|(?<![A-Za-z])([A-Z])\s*풀/gu;
const nameOf = (m: RegExpMatchArray) => {
  const n = m.slice(1).find((g) => g !== undefined)!;
  return /^\d+$/u.test(n) ? `Pool #${n}` : `Pool ${n.toUpperCase()}`;
};

const NEG = "(?:\\bnot|n't|\\bnever|\\bcannot be|\\bno longer)";
const NOT_OPEN = new RegExp(`${NEG}\\s+(?:\\w+\\s+)?open\\b`, "iu");
const NOT_OPEN_KO = /열려\s?있지\s?않|열리지\s?않|안\s?열/iu;
const IS_OPEN = /(?<!\b(?:can|could|will|would|may|might|to|only)\s+(?:be\s+)?)\b(?:re)?open(?:ed|s)?\b|\bunblocked\b|열려\s?있|열린|열렸|정상/iu;
const NOT_CLOSED = new RegExp(`${NEG}\\s+(?:\\w+\\s+)?(?:narrowed|blocked|marked|left out)\\b`, "iu");
const NOT_CLOSED_KO = /막히지\s?않|좁혀지지\s?않|빠지지\s?않/iu;
const IS_CLOSED = /\b(?:narrowed|blocked|closed|left out)\b|막혔|막혀|막힌|차단|좁혀|좁아|빠졌|빠져|제외/iu;

/** What a stretch of words says about a pool: open, closed, both or nothing. */
const notOpenIn = (t: string) => NOT_OPEN.test(t) || NOT_OPEN_KO.test(t);
const notClosedIn = (t: string) => NOT_CLOSED.test(t) || NOT_CLOSED_KO.test(t);

function saysOf(text: string): { open: boolean; closed: boolean } {
  const notOpen = notOpenIn(text);
  const notClosed = notClosedIn(text);
  return { open: notClosed || (!notOpen && IS_OPEN.test(text)), closed: notOpen || (!notClosed && IS_CLOSED.test(text)) };
}

/** A state said of no named pool, only where the words are plainly a state ("is open", "열려 있"). */
// "why a pool is marked", "when a pool is narrowed": how the platform works, not a state read.
const PLAIN_CLOSED = /(?<!\b(?:a|any|each|every|why|when|if|once|until)\s+(?:\w+\s+)?)\b(?:is|are|was|were|it's|now|still|stays?)\s+(?:now\s+|still\s+)?(?:narrowed|blocked|closed|left out|marked)\b|막혔|막혀\s?있|차단됐|빠졌|빠져\s?있/iu;
const PLAIN_OPEN = /\b(?:is|are|it's|now|currently|already|still|stays?)\s+(?:now\s+|already\s+|still\s+)?open\b|열려\s?있(?!지)|열렸/iu;

/** "Pool A and B", "Pool A, B or C": every letter is a pool. */
const expandLists = (text: string) =>
  text.replace(/\b([Pp]ool)\s+([A-Z])((?:\s*(?:,|and|or|&|와|과)\s*[A-Z]\b)+)/gu, (_m, word: string, first: string, rest: string) =>
    `${word} ${first}${rest.replace(/([A-Z])\b/gu, `${word} $1`)}`,
  );

function poolClaims(text: string, facts: Facts): string[] {
  const bad: string[] = [];
  text = expandLists(text);
  const states = Object.values(facts.pools);
  for (const sentence of text.split(/(?<=[.!?。])\s+|[\n;]/u)) {
    const marks = [...sentence.matchAll(POOL)];
    const lead = marks.length > 0 ? sentence.slice(0, marks[0].index) : sentence;
    // Said of no pool by name: every pool read must agree with it.
    const isOpen = (s: string) => s === "Open" || s === "Small cap";
    if (PLAIN_OPEN.test(lead) && !notOpenIn(lead) && (states.length === 0 || !states.every(isOpen))) bad.push(`open: ${lead.trim()}`);
    if (PLAIN_CLOSED.test(lead) && !notClosedIn(lead) && (states.length === 0 || states.some(isOpen))) bad.push(`closed: ${lead.trim()}`);
    // "Pool A and Pool B are open", "Pool B, like Pool A, is open": a pool whose own words say nothing takes what the rest of the sentence says.
    const slices = marks.map((m, i) => ({ name: nameOf(m), said: sentence.slice(m.index, marks[i + 1]?.index ?? sentence.length) }));
    for (let i = slices.length - 2; i >= 0; i--) {
      const own = saysOf(slices[i].said);
      if (!own.open && !own.closed) slices[i].said += slices[i + 1].said;
    }
    for (const { name, said } of slices) {
      const state = facts.pools[name];
      if (!state) {
        bad.push(name);
        continue;
      }
      const { open, closed: shut } = saysOf(said);
      if ((open && !isOpen(state)) || (shut && isOpen(state))) bad.push(said.trim());
      if (/\bblocked\b|차단/iu.test(said) && state !== "Blocked" && !notClosedIn(said)) bad.push(said.trim());
    }
  }
  return bad;
}

const CANCELLED = /\bcancel(?:l?ed)\b|취소/iu;
const REVERTED = /\breverted\b|\bfailed\b|실패/iu;
const WENT = /\bwent through\b|\bsucceeded\b|\bsuccessful(?:ly)?\b|성공|체결/iu;
/** Said as the test's outcome; "if it passes" and "only passing the test" are how the platform works, not an outcome. */
const COND = "(?<!\\b(?:if|once|when|until|unless|only)\\s+(?:it|the test|the trial|your pool|the pool)?\\s*)";
const TEST_PASSES = new RegExp(
  `${COND}\\b(?:will|would|can|could|should)\\s+pass\\b|${COND}\\bpass(?:es|ing)\\b(?!\\s+the test\\s+(?:does|opens|reopens))|\\bha(?:s|ve) passed\\b|\\breopen(?:ed)?\\s+(?:it|the pool|your pool|pool [A-Z])?\\s*now\\b|\\bwill (?:re)?open (?:it|the pool|your pool|pool [A-Z])\\b|(?:지금|이제|바로)[^.]*(?:통과|다시\\s*열)(?!해야|하면|하지|못)|통과했|통과할\\s*(?:수|거)|통과돼|통과됩`,
  "iu",
);
const TEST_NOT = /\b(?:would|will|can|could|does|do)\s*(?:not|n't)\s+pass\b|\bnot passing\b|\bfails?\b the test|통과하지|통과\s*못|통과\s*안/iu;

/** One way to write the same words: no zero-width or markdown marks, plain quotes, NFKC digits and letters. */
export function plain(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060\uFEFF\u00AD]/gu, "")
    .replace(/[\u2018\u2019\u02BC\u2032]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[*_`~]+/gu, "");
}

/** Everything in the answer the tools did not read; empty when it is clean. */
export function notRead(answer: string, results: readonly ToolResult[]): string[] {
  // Only what was read: a tool that turned the request away read nothing, and may echo the model's own input.
  const read = results.filter((r) => r.ok);
  const says = read.map((r) => r.say.map(plain)).flat();
  // A tool's sentence repeated as it is needs no further reading.
  let rest = plain(answer);
  for (const s of [...says].sort((a, b) => b.length - a.length)) rest = rest.split(s).join(" ");
  rest = rest.replace(/uniswap\s+v4/giu, "Uniswap");
  const facts: Facts = { pools: Object.assign({}, ...read.map((r) => r.facts?.pools ?? {})), tx: read.findLast((r) => r.facts?.tx)?.facts?.tx, test: read.findLast((r) => r.facts?.test)?.facts?.test };
  const bad = madeUp(rest, allowedFrom(says));
  const units = withUnits(says.join("\n"));
  for (const u of withUnits(rest)) if (!units.has(u)) bad.push(u);
  for (const re of WORDED) {
    const m = re.exec(rest);
    if (m) bad.push(m[0].trim());
  }
  bad.push(...poolClaims(rest, facts));
  if (CANCELLED.test(rest) && facts.tx !== "cancelled") bad.push("cancelled");
  if (REVERTED.test(rest) && facts.tx !== "cancelled" && facts.tx !== "reverted") bad.push("reverted");
  if (WENT.test(rest) && facts.tx !== "success") bad.push("went through");
  if (TEST_NOT.test(rest) ? facts.test !== "fails" : TEST_PASSES.test(rest) && facts.test !== "passes") bad.push("the test");
  return bad;
}
