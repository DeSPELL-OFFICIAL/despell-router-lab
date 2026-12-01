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

const POOL = /\bpool\s*#?([a-z]\b|\d{1,4}\b)|(?:풀\s*([A-Za-z])(?![A-Za-z]))|(?:(?<![A-Za-z])([A-Z])\s*풀)/giu;
const nameOf = (m: RegExpMatchArray) => {
  const n = m[1] ?? m[2] ?? m[3];
  return /^\d+$/u.test(n) ? `Pool #${n}` : `Pool ${n.toUpperCase()}`;
};

const NOT_OPEN = /\b(?:not|isn't|never|cannot be|no longer)\s+(?:\w+\s+)?open\b|열려\s?있지\s?않|열리지\s?않|안\s?열/iu;
const IS_OPEN = /\bopen\b(?!\s+again)|열려\s?있|열린|열렸|정상/iu;
const NOT_CLOSED = /\b(?:not|isn't|no longer)\s+(?:\w+\s+)?(?:narrowed|blocked|marked|left out)|막히지\s?않|좁혀지지\s?않|빠지지\s?않/iu;
const IS_CLOSED = /\b(?:narrowed|blocked|closed|left out)\b|막혔|막혀|막힌|차단|좁혀|좁아|빠졌|빠져|제외/iu;

/** What a stretch of words says about a pool: open, closed, both or nothing. */
function saysOf(text: string): { open: boolean; closed: boolean } {
  const notOpen = NOT_OPEN.test(text);
  const notClosed = NOT_CLOSED.test(text);
  return { open: notClosed || (!notOpen && IS_OPEN.test(text)), closed: notOpen || (!notClosed && IS_CLOSED.test(text)) };
}

/** A state said of no named pool, only where the words are plainly a state ("is open", "열려 있"). */
const PLAIN_OPEN = /\b(?:is|are|it's|now|currently|already|still|stays?)\s+(?:now\s+|already\s+|still\s+)?open\b|열려\s?있(?!지)|열렸/iu;

function poolClaims(text: string, facts: Facts): string[] {
  const bad: string[] = [];
  const states = Object.values(facts.pools);
  for (const sentence of text.split(/(?<=[.!?。])\s+|[\n;]/u)) {
    const marks = [...sentence.matchAll(POOL)];
    const lead = marks.length > 0 ? sentence.slice(0, marks[0].index) : sentence;
    if (PLAIN_OPEN.test(lead) && !NOT_OPEN.test(lead) && !states.includes("Open")) bad.push(`open: ${lead.trim()}`);
    const closed = saysOf(lead).closed && !NOT_OPEN.test(lead);
    if (closed && !states.some((s) => s !== "Open")) bad.push(`closed: ${lead.trim()}`);
    marks.forEach((m, i) => {
      const name = nameOf(m);
      const state = facts.pools[name];
      const said = sentence.slice(m.index, marks[i + 1]?.index ?? sentence.length);
      if (!state) return void bad.push(name);
      const { open, closed: shut } = saysOf(said);
      if ((open && state !== "Open") || (shut && (state === "Open" || state === "Small cap"))) bad.push(said.trim());
      if (/\bblocked\b|차단/iu.test(said) && state !== "Blocked" && !NOT_CLOSED.test(said)) bad.push(said.trim());
    });
  }
  return bad;
}

const CANCELLED = /\bcancel(?:l?ed)\b|취소/iu;
const REVERTED = /\breverted\b|\bfailed\b|실패/iu;
const WENT = /\bwent through\b|\bsucceeded\b|\bsuccessful(?:ly)?\b|성공|체결/iu;
const TEST_PASSES = /\b(?:test (?:now )?passes|passes now|would pass|has passed|have passed)\b|(?:지금|이제)[^.]*통과(?!해야|하면|하지)|통과했/iu;
const TEST_NOT = /\bwould not pass\b|\b(?:doesn't|does not) pass\b|통과하지|통과 못/iu;

/** Everything in the answer the tools did not read; empty when it is clean. */
export function notRead(answer: string, results: readonly ToolResult[]): string[] {
  const says = results.flatMap((r) => r.say);
  // A tool's sentence repeated as it is needs no further reading.
  let rest = answer;
  for (const s of [...says].sort((a, b) => b.length - a.length)) rest = rest.split(s).join(" ");
  rest = rest.replace(/uniswap\s+v4/giu, "Uniswap");
  const facts: Facts = { pools: Object.assign({}, ...results.map((r) => r.facts?.pools ?? {})), tx: results.findLast((r) => r.facts?.tx)?.facts?.tx, test: results.findLast((r) => r.facts?.test)?.facts?.test };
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
