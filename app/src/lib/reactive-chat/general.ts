/*
  The check on the model's words when no tool read the chain for them: a
  general answer, how the platform works or what the chat can do. Nothing
  was read, so nothing in it may stand for a reading: no number, address or
  hash, no pool by name, no transaction of the person's, no state or outcome
  unless it says how things work ("once its fee changes, a pool is marked"),
  no yes or no, nothing of the person, of a wallet or of what has been, no word of signing or of a button, nothing about what is
  simulated, no speed or time, nothing but Korean and English, no link, and at most three sentences. It has to speak of what
  was asked about. What fails is not
  shown: the page says what the chat can do, or the server explains what was asked, instead. The reasons are codes, so they
  can be counted without the words. This is a list of words,
  so some other wording passes; the page marks every such answer as not read
  from the chain.
*/

import { koPast } from "./intent";
import { langOf } from "./reply";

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
/** A count of pools, swaps or fees in words: only a read knows how many there are. */
const COUNTED =
  /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|both|several|many|few|couple of)\s+(?:of\s+the\s+)?(?:pools?|swaps?|fees?|marks?|trades?)\b|(?<![가-힣])(?:두|세|네|여러|몇)\s*(?:개의?\s*)?(?:풀|스왑|거래)|풀\s*(?:(?:이|은|는|가)\s*)?(?:두|세|네|여러)\s*개|둘\s*다/iu;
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
  /\b(?:open|opens|opened|reopen|reopens|reopened|unblocked|available|swappable|usable|fine|ok|okay|safe|narrow(?:ed|s)?|block(?:ed|s)?|closed?|frozen|marked|landed|left out|excluded|paused|halted|disabled|locked|unavailable|(?:go|goes|went|gone) through|is through|succeed\w*|success\w*|executed|complet\w+|confirmed|finali[sz]ed|done|finished|filled|settled|received|arrived|worked|made it|cancel(?:l)?ed|refused|rejected|denied|revert(?:ed|s)?|fail(?:ed|s|ure)?|pass(?:es|ed)?|ready|possible)\b|\bmarks?\s+(?:is|are|was|were|has|have)\b|\b(?:written|wrote|put)\b.*\bmarks?\b|열려|열린|열렸|열림|다시\s*열|열\s*수\s*있|정상|문제\s*없|\b(?:healthy|low|high|cheap|expensive|smooth(?:ly)?|stable|great|good|bad)\b|낮아|낮은|높아|높은|싸요|싼\s|비싸|건강|원활|안정|(?<![가-힣])(?:막|좁|닫|멈)|제외|빠졌|빠져|빠진|차단|정지|성공|체결|완료|끝났|처리[됐되]|확정|확인됐|받았|받으셨|들어왔|도착|잘\s*(?:됐|되었|갔)|취소|거절|거부|실패|되돌려졌|무산|통과|적혔|적었|쓰였|써졌|찍혔|붙었|남았|표시(?:됐|되었|했|를\s*썼)|가능/iu;
/** Simulated or not: the server says it, and only of a fork. */
const REAL_OR_NOT = /\bsimulat\w*|\b(?:real|live|fake|genuine)\b|흉내|시뮬|실제|진짜|가짜/iu;
/** Signing, or a button to press: only a card asks for that, and only of what it shows. */
const SIGN_IT =
  /\b(?:sign(?:s|ed|ing|atures?)?|approv\w*|confirm\w*|press\w*|tap(?:s|ped|ping)?|click\w*|hit|push|buttons?)\b|^\W*send\b|\b(?:just|then|now|please|and)\s+send\b|서명|승인|누르|눌러|클릭|버튼|탭\s*하|확인\s*(?:을|하|해)/iu;
/** The person, a wallet, what has been. */
const YOU = /\b(?:you|your|yours|yourself)\b|(?<![가-힣])(?:내|네|제|당신(?:의|이|은|께)?|본인(?:의|이|은)?)(?=\s)/iu;
const WALLET = /\bwallets?\b|지갑/iu;
const PAST =
  /\b(?:it|that|this|they|all|everything)\s+(?:did|was|were|has|had|is\s+(?:in|there|over))\b|\b(?:went|came|got|arrived|happened|turned out|worked out)\b/iu;
/** Reassurance, or money said to be somewhere: what only a read could say, however it is put. */
const REASSURES =
  /\ball\s+(?:good|set|fine|well)\b|\beverything(?:'s|\s+is)\s+(?:good|fine|ok|okay|well|great)\b|nothing to worry|no worries|(?:don't|do not|no need to|not to)\s+worry|\bno (?:problem|trouble|issue)s?\b|\b(?:go|goes|going|went)\s+well\b|\balways\s+(?:go|goes|work|works|succeed|succeeds|pass|passes)\b|\b(?:the\s+)?(?:eth|usdc|money|funds|tokens?)\s+(?:is|are)\s+(?:there|here|in|safe|back)\b|걱정|안심|순조|괜찮|잘\s*(?:돼|되|있|돌아|굴러|가요)|다\s*(?:좋|잘)|(?:eth|usdc|이더|돈|토큰|코인)\s*(?:가|이|는|은)\s*(?:잘\s*)?(?:있|왔|들어|도착)/iu;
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
/** A promise to look, or a word that it cannot: no answer at all. */
const PROMISE =
  /\b(?:i'll|i will|i'm going to|i am going to|let me|i can't|i cannot|i can not|i'm unable to|i am unable to)\s+(?:go\s+and\s+|now\s+)?(?:check|look|see|find|verify|get back|look into|read|fetch|confirm)\b|\bchecking\s+(?:on|that|it|now)\b|(?:확인|알아|찾아|살펴|조회|체크)(?:해)?\s*(?:볼게|보겠|봐\s*드릴게|드릴게|할게|하겠)|확인할\s*수\s*없|알\s*수\s*없/iu;

/** How things work: "when", "once", "until", "-면", "-려면", "-야". */
const GENERIC = /\b(?:if|when|whenever|once|until|unless|only|after|before)\b|(?:면|때|까지|려면|어야|아야|해야)(?=[\s,.!?)]|$)/iu;
/** A sentence that starts with a yes or a no. */
const YES_NO = /^[^\p{L}]*(?:yes|yeah|yep|yup|sure|certainly|absolutely|definitely|indeed|of course|correct|nope|no|nah|네|넵|예|응|물론(?:이죠|이에요|입니다)?|그럼요|당연하죠|그래요|됩니다|돼요|아니요|아니오|아니에요|아뇨|맞아요|맞습니다)(?!\p{L})/iu;

/**
  Why the words cannot be shown as a general answer (to `question`, when given), as codes; empty when they can.
  language: not the question's; promise: a promise to look, or that it cannot; letters: other than Korean and English; link; time: a time or a speed; number: a number, or a count; pool-name; transaction:
  a particular one; long: more than three sentences; you: the person; wallet; past: what has been; yes-no; sign: signing or a
  button; simulated: simulated or not; state: a state, an outcome or reassurance; topic: nothing of what was asked about.
*/
export function generalProblems(text: string, question?: string): string[] {
  const t = plain(text);
  const bad = new Set<string>();
  if (question !== undefined && langOf(plain(question)) !== langOf(t)) bad.add("language");
  if (PROMISE.test(t)) bad.add("promise");
  if (OTHER_LETTERS.test(t)) bad.add("letters");
  if (LINK.test(t)) bad.add("link");
  if (TIMED.some((re) => re.test(t))) bad.add("time");
  if (NUMBER.test(t.replace(/uniswap\s+v4/giu, "Uniswap")) || COUNTED.test(t)) bad.add("number");
  if (POOL_NAME.test(t)) bad.add("pool-name");
  if (THAT_TX.test(t)) bad.add("transaction");
  const all = sentences(t);
  if (all.length > MAX_SENTENCES) bad.add("long");
  for (const s of all) {
    if (YOU.test(s)) bad.add("you");
    if (WALLET.test(s)) bad.add("wallet");
    if (PAST.test(s) || koPast(s)) bad.add("past");
    if (REASSURES.test(s)) bad.add("state");
    if (YES_NO.test(s)) bad.add("yes-no");
    else if (SIGN_IT.test(s)) bad.add("sign");
    else if (REAL_OR_NOT.test(s)) bad.add("simulated");
    else if (JUDGES.test(s) && !GENERIC.test(s)) bad.add("state");
  }
  if (question !== undefined && !onTopic(question, t)) bad.add("topic");
  return [...bad];
}
