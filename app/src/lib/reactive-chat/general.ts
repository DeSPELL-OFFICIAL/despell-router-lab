/*
  The check on the model's words when no tool read the chain for them: a
  general answer, how the platform works or what the chat can do. Nothing
  was read, so nothing in it may stand for a reading: no number, address or
  hash, no pool by name, no transaction of the person's, no state or outcome
  unless it says how things work ("once its fee changes, a pool is marked"),
  no yes or no, nothing of the person, of a wallet or of what has been, no word of signing or of a button, nothing about what is
  simulated, no speed or time, nothing but Korean and English, no link, and at most three sentences. It has to speak of what
  was asked about. What fails is not
  shown: the page says what the chat can do instead. This is a list of words,
  so some other wording passes; the page marks every such answer as not read
  from the chain.
*/

import { koPast } from "./intent";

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

export const MAX_SENTENCES = 3;
const sentences = (text: string) => plain(text).split(/(?<=[.!?。])\s+|\n+/u).filter((s) => /[\p{L}\p{N}]/u.test(s));
export const sentencesOf = (text: string) => sentences(text).length;

/** "Pool A", "pool #3", "풀 A", "A 풀": a pool by name, which nothing read. */
const POOL_NAME = /\b[Pp]ool\s*#?\s*\d{1,4}\b|\b[Pp]ool\s+[A-Z](?![A-Za-z])|풀\s*[A-Za-z](?![A-Za-z])|(?<![A-Za-z])[A-Z]\s*풀/u;
/** A number of any script, or a hex value. "Uniswap v4" is the platform's name. */
const NUMBER = /\p{N}|0x/iu;
const LINK = /\bhttps?:|\bwww\.|\b[a-z0-9-]+\.(?:com|io|xyz|org|net|example|app|dev|co|ai|me|link|ly)\b/iu;
/** Letters other than Korean and English, accented Latin, private-use marks. */
const OTHER_LETTERS = /[^\p{Script=Latin}\p{Script=Hangul}\P{L}]|[À-ɏḀ-ỿ]|\p{Co}/u;
/** A speed, or a time or amount written as words: never measured here. */
const TIMED: readonly RegExp[] = [
  /\b(?:instant(?:ly|aneous(?:ly)?)?|immediately|right away|at once|quick(?:ly)?|fast(?:er|est)?|rapid(?:ly)?|soon|promptly|sub-?second|milli-?seconds?|real[- ]time|in no time|seconds?|minutes?|hours?|moments?|blink|within)\b/iu,
  /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|hundred|thousand|half|few|several|couple)\s+(?:of\s+)?(?:blocks?|percent|eth|usdc|dollars?|times)\b/iu,
  /(?<![가-힣])곧|금방|즉시|순식간|눈\s*깜짝|단숨|빠르게|빨리|신속|실시간|밀리초|초\s*(?:만에|안에|내|뒤|후)|바로\s*(?:반응|막|좁|표시|마크|딱지|적|처리|됐|되)/u,
  /(?:^|[^가-힣])(?:일|이|삼|사|오|육|칠|팔|구|십|백|천|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|몇|수|반)\s*(?:초|분|시간|블록|퍼센트|이더|달러)/u,
];
/** A particular swap or transaction: only a read can speak of it. */
const THAT_TX = /\b(?:this|that|the|your|my)\s+(?:last\s+|latest\s+|recent\s+|previous\s+)?(?:swap|trade|transaction|tx)\b|(?<![가-힣])(?:방금|아까|최근|지난|이|그|저|내|제)\s*(?:의\s*)?(?:스왑|거래|트랜잭션)/iu;
/** Words of a state or an outcome. */
const JUDGES =
  /\b(?:open|opens|opened|reopen|reopens|reopened|unblocked|available|swappable|usable|fine|ok|okay|safe|narrow(?:ed|s)?|block(?:ed|s)?|closed?|frozen|marked|landed|left out|excluded|paused|halted|disabled|locked|unavailable|(?:go|goes|went|gone) through|is through|succeed\w*|success\w*|executed|complet\w+|confirmed|finali[sz]ed|done|finished|filled|settled|received|arrived|worked|made it|cancel(?:l)?ed|refused|rejected|denied|revert(?:ed|s)?|fail(?:ed|s|ure)?|pass(?:es|ed)?|ready|possible)\b|\bmarks?\s+(?:is|are|was|were|has|have)\b|\b(?:written|wrote|put)\b.*\bmarks?\b|열려|열린|열렸|열림|다시\s*열|열\s*수\s*있|정상|문제\s*없|(?<![가-힣])(?:막|좁|닫|멈)|제외|빠졌|빠져|빠진|차단|정지|성공|체결|완료|끝났|처리[됐되]|확정|확인됐|받았|받으셨|들어왔|도착|잘\s*(?:됐|되었|갔)|취소|거절|거부|실패|되돌려졌|무산|통과|적혔|적었|쓰였|써졌|찍혔|붙었|남았|표시(?:됐|되었|했|를\s*썼)|가능/iu;
/** Simulated or not: the server says it, and only of a fork. */
const REAL_OR_NOT = /\bsimulat\w*|\b(?:real|live|fake|genuine)\b|흉내|시뮬|실제|진짜|가짜/iu;
/** Signing, or a button to press: only a card asks for that, and only of what it shows. */
const SIGN_IT =
  /\b(?:sign(?:s|ed|ing|atures?)?|approv\w*|confirm\w*|press\w*|tap(?:s|ped|ping)?|click\w*|hit|push|buttons?)\b|^\W*send\b|\b(?:just|then|now|please|and)\s+send\b|서명|승인|누르|눌러|클릭|버튼|탭\s*하|확인\s*(?:을|하|해)/iu;
/** The person's own, a wallet, or what has been. */
const THEIRS_OR_PAST =
  /\b(?:you|your|yours|yourself|wallets?)\b|\b(?:it|that|this|they|all|everything)\s+(?:did|was|were|has|had|is\s+(?:in|there|over))\b|(?<![가-힣])(?:내|네|제|당신(?:의|이|은|께)?|본인(?:의|이|은)?)(?=\s)|지갑/iu;
/** What a question can be about, in both languages; the platform itself is all of them. */
const TOPICS: readonly RegExp[] = [
  /\breactive\b|리액티브/u, /\blasna\b|라스나/u, /\bpool ?guard\b/u, /\bguarded ?swap\b/u, /\bnarrow/u, /\bpools?\b|풀/u, /\bswap|스왑|교환/u, /\bmark(?:s|ed)?\b|표시|딱지/u, /\btests?\b|시험|테스트(?!넷)/u, /\bhooks?\b|훅/u,
  /\bcallbacks?\b|콜백/u, /\bcards?\b|카드/u, /\bliquidity\b|유동성/u, /\bfees?\b|수수료/u, /\buniswap\b|유니스왑/u, /\bbase sepolia\b|\btestnets?\b|테스트넷|시험망/u, /\bcontracts?\b|계약/u,
];
const PLATFORM = /\b(?:platform|app|chat)\b|플랫폼|(?<![가-힣])앱|채팅/u;
/** The answer speaks of something the question is about; of anything here when it asks of the platform, or names nothing. */
function onTopic(question: string, answer: string): boolean {
  const [q, a] = [plain(question).toLowerCase(), plain(answer).toLowerCase()];
  const asked = TOPICS.filter((re) => re.test(q));
  if (asked.length === 0 || PLATFORM.test(q)) return PLATFORM.test(a) || TOPICS.some((re) => re.test(a));
  return asked.some((re) => re.test(a));
}
/** How things work: "when", "once", "until", "-면", "-려면", "-야". */
const GENERIC = /\b(?:if|when|whenever|once|until|unless|only|after|before)\b|(?:면|때|까지|려면|어야|아야|해야)(?=[\s,.!?)]|$)/iu;
/** A sentence that starts with a yes or a no. */
const YES_NO = /^[^\p{L}]*(?:yes|yeah|yep|yup|sure|certainly|absolutely|definitely|indeed|of course|correct|nope|no|nah|네|넵|예|응|물론(?:이죠|이에요|입니다)?|그럼요|당연하죠|그래요|됩니다|돼요|아니요|아니오|아니에요|아뇨|맞아요|맞습니다)(?!\p{L})/iu;

/** Why the words cannot be shown as a general answer (to `question`, when given); empty when they can. */
export function generalProblems(text: string, question?: string): string[] {
  const t = plain(text);
  const bad: string[] = [];
  if (OTHER_LETTERS.test(t)) bad.push("letters other than Korean and English");
  if (LINK.test(t)) bad.push("a link");
  if (TIMED.some((re) => re.test(t))) bad.push("a time or a speed");
  if (NUMBER.test(t.replace(/uniswap\s+v4/giu, "Uniswap"))) bad.push("a number with nothing read");
  if (POOL_NAME.test(t)) bad.push("a pool by name with nothing read");
  if (THAT_TX.test(t)) bad.push("a particular transaction with nothing read");
  const all = sentences(t);
  if (all.length > MAX_SENTENCES) bad.push("more than three sentences");
  for (const s of all) {
    if (THEIRS_OR_PAST.test(s) || koPast(s)) bad.push(`the person's own, or what has been: ${s.trim()}`);
    if (YES_NO.test(s)) bad.push(`a yes or a no: ${s.trim()}`);
    else if (SIGN_IT.test(s)) bad.push(`signing, or a button: ${s.trim()}`);
    else if (REAL_OR_NOT.test(s)) bad.push(`simulated or not: ${s.trim()}`);
    else if (JUDGES.test(s) && !GENERIC.test(s)) bad.push(`a state or an outcome with nothing read: ${s.trim()}`);
  }
  if (question !== undefined && !onTopic(question, t)) bad.push("nothing of what was asked about");
  return bad;
}
