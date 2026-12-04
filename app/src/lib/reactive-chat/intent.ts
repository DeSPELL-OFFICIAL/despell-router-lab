import type { ToolName, Want } from "./tools";

/*
  What the person's own words ask to be read, English or Korean. The model
  picks the tools; these words are read when it picked none, so that a
  question only the chain can answer is never answered without it. The
  scripted model picks by them too.
*/

export type Intent = { tool: ToolName; input: Record<string, unknown> };

/** A transaction the person names, whole or not, in small letters; an address (40 digits) is none. The tool says so when it is not a hash. */
const NAMED_TX = /0x(?![0-9a-f]{40}(?![0-9a-f]))[0-9a-f]+/iu;
export const namedTx = (text: string): string | null => NAMED_TX.exec(text)?.[0].toLowerCase() ?? null;

const SWAP = /\bswap|\btrade|바꿔|바꾸|바꿀|교환|스왑/u;
const OUTCOME = /\b(?:go|went|gone)\s+through|succe(?:ss|ed)|\bconfirmed\b|\bdone\b|\bcomplete|\bcancel|\brevert|\bfail|\bland|\bwork(?:ed)?\b|됐|되었|됬|성공|완료|체결|취소|실패|통과|되돌려졌|되돌아|끝났/u;
/** A question of how something went with nothing named: "됐어?", "Did it go through?", "Where is my ETH?". */
const HOW_IT_WENT: readonly RegExp[] = [
  /\b(?:did|has|have|is|was|are|were)\s+(?:it|that|this|everything|they|we|i)\b.*\b(?:go|gone|through|work\w*|ok|okay|good|fine|safe|land\w*|arriv\w*|in|over|set|done|finished|happen\w*|succe\w*|get|got|receive\w*|lose|lost)\b/u,
  /\bwhere(?:'s|’s|\s+is|\s+are|\s+did)\b.*\b(?:eth|money|funds|usdc|coins?|tokens?)\b/u,
  /\b(?:my|the)\s+(?:eth|money|funds|usdc|coins?|tokens?|balance)\b.*(?:\?|\b(?:safe|back|gone|lost|arriv\w*)\b)/u,
  /^\W*(?:and\s+|so\s+)?(?:done|success\w*|finished|confirmed|all\s+(?:good|set|done)|completed?|ok|okay|good|worked|result|status|any\s+(?:luck|update|news)|what\s+happened)\W*\?/u,
  /됐|됬|되었|됐나|된\s*(?:거|건|걸)|되긴|성공|완료|끝났|체결|취소|실패|통과|처리|도착|들어왔|들어온|받았|받은|잘\s*갔|결과|어디\s*(?:갔|있|로)|안전|(?<![가-힣])(?:내|제)\s*(?:돈|eth|이더|usdc|코인|토큰)/u,
];

/** The one USDC amount named; null when the words hold any other number, or it is written in parts ("1,050", "1 050", "5e1"). */
function amountOf(text: string): string | null {
  const numbers = text.match(/\d+(?:[.,]\d+)*/gu) ?? [];
  if (numbers.length !== 1) return null;
  return /(?<![\d.,])(\d+(?:\.\d+)?)\s*usdc/iu.exec(text)?.[1] ?? null;
}

/* The only words a swap card is shown for: the whole message (after a "why ...?" question, which holds no number) says to
   swap one amount of USDC to ETH. Anything more (not, if, "of it", another coin, buying USDC) does not fit. */
const AMT = String.raw`(\d{1,9}(?:\.\d{1,6})?)`;
const SWAP_EN = new RegExp(
  String.raw`^(?:(?:hi|hey|hello|ok|okay|please|now|can you|could you|would you|i want to|i would like to|i['’]d like to|let['’]s|help me)[,\s]+)*(?:swap|convert|exchange|trade)\s+${AMT}\s*(?:test\s+)?usdc\s+(?:to|for|into)\s+(?:w?eth|ether)(?:(?:\s*,\s*|\s+)(?:please|now|thanks|for me|on base sepolia))*\s*[.!?]*$`,
  "u",
);
const SWAP_KO = new RegExp(
  String.raw`^(?:(?:지금|좀|그럼|이제|안녕|안녕하세요)[,\s]+)*${AMT}\s*(?:테스트\s*)?usdc\s*(?:를|을)?\s*(?:지금\s+|좀\s+)?(?:w?eth|이더리움|이더)\s*(?:로|으로)\s*(?:지금\s+|좀\s+)?(?:(?:바꿔|교환해|스왑해)(?:\s*(?:줘|주세요|줄래|줄\s*수\s*있어))?|바꾸고\s*싶어|바꿀래)요?\s*[.!?~]*$`,
  "u",
);
const WHY_FIRST = /^[^.!?\n\d]*(?:왜|\bwhy\b)[^.!?\n\d]*\?\s+/u;

/** The USDC amount of the swap the person's words plainly ask for, or null: no card is shown then, whoever picked it. */
export function swapAsked(text: string): string | null {
  const t = text.trim().toLowerCase().replace(WHY_FIRST, "");
  return SWAP_EN.exec(t)?.[1] ?? SWAP_KO.exec(t)?.[1] ?? null;
}

/* The only questions the model's own words may answer: how the platform works, in a few forms. Every sentence of the message
   has to fit one, and none may speak of the person's own, of now, or of what has been. What a thing is, it may say of a name
   or of a kind ("a pool", "pools"), not of the one there is ("the pool", "this fee"): that is a question of its state. */
const NAME = String.raw`(?:reactive(?: lasna)?|lasna|pool ?guard|guarded ?swap|narrowed|uniswap|base sepolia|liquidity)`;
const KIND = String.raw`(?:pool|swap|mark|test|hook|callback|card|fee|testnet|contract)`;
const THIS = String.raw`(?:(?:this|the) (?:platform|app|chat))`;
const A_THING = String.raw`(?:${NAME}|${THIS}|an? ${KIND}|${KIND}s)`;
const THING = String.raw`(?:${NAME}|${THIS}|(?:(?:an?|the) )?${KIND}s?)`;
const REST = String.raw`(?: [a-z'’,-]+){0,10}`;
const HOW_EN = new RegExp(
  "^(?:" +
    [
      String.raw`how (?:does|do) (?:it|this|${THING}${REST}) work`,
      String.raw`how (?:do|does|can) (?:i|you|we|people|someone|anyone) (?:open|reopen|swap|add|pass|raise|use|start|mark|test|sign)${REST}`,
      String.raw`what(?:'s|’s| is| are) ${A_THING}`,
      String.raw`what (?:do|does) ${A_THING} (?:mean|do)`,
      String.raw`what (?:can|do) you do(?: here)?`,
      String.raw`what happens (?:if|when|once|after) (?:an? ${KIND}|any ${KIND}|${KIND}s|someone|anyone|people)${REST}`,
      String.raw`why (?:do|does) (?:you|we|people|${A_THING}) (?:use|need|watch)${REST}`,
      String.raw`(?:please )?(?:explain|describe|tell me) how (?:it|this|${THING}${REST}) works?`,
    ].join("|") +
    ")$",
  "u",
);
const NAME_KO = String.raw`(?:(?:이 )?(?:플랫폼|앱|채팅)|reactive|리액티브|lasna|라스나|poolguard|guardedswap|narrowed|시험|테스트|훅|콜백|카드|유동성|유니스왑|uniswap|base sepolia|테스트넷|시험망|계약)`;
const THING_KO = String.raw`(?:${NAME_KO}|풀|스왑|표시|딱지|수수료)`;
const HOW_KO: readonly RegExp[] = [
  new RegExp(String.raw`^${NAME_KO}(?:이|가|은|는|란|이란)? (?:뭐야|뭐예요|뭐에요|뭔가요|무엇인가요|무슨 뜻이야|무슨 뜻이에요|무슨 뜻인가요)$`, "u"),
  new RegExp(String.raw`^${THING_KO}(?:이|가|은|는|을|를|에)? (?:다시 )?어떻게 (?:동작|작동|하는|하나|해요?$|해야|열어|열지|열면|열기|넣|통과|바꾸|바꿔|쓰|써|사용|시작|만들)[가-힣 ]{0,10}$`, "u"),
  new RegExp(String.raw`^(?:이건|이거|여기는?) 어떻게 (?:동작|작동|쓰|써|사용)[가-힣 ]{0,10}$`, "u"),
  /^(?:서명|승인)(?:은|을)? 어떻게 해(?:요|야 해|야 해요)?$/u,
  new RegExp(String.raw`^${THING_KO}(?:이|가|은|는|을|를)? [가-힣]+면 어떻게 (?:돼|되나|되는)[가-힣 ]{0,6}$`, "u"),
  new RegExp(String.raw`^왜 ${THING_KO}(?:이|가|을|를)? (?:필요|써야|쓰는)[가-힣 ]{0,6}$`, "u"),
  new RegExp(String.raw`^${THING_KO}(?:이|가|은|는)? 어떻게 (?:동작|작동)하는지 설명해 ?(?:줘|주세요|줄래)요?$`, "u"),
  /^(?:여기서 |넌 |너는 )?(?:뭐|뭘|무엇을) (?:할 수 있어|할 수 있어요|할 수 있나요|할 수 있니)$/u,
];
/** The one there is, not the kind: a question of its state. */
const THE_ONE = /\b(?:the|this|that|these|those)\s+(?:[a-z]+\s+)?(?:pool|swap|fee|mark|trade|transaction|quote)s?\b|(?:^|\s)(?:이|그|저)\s*(?:풀|스왑|수수료|표시|딱지|거래)|[가-힣]고\s*있|(?:는|은)\s*중/u;
/** The person's own, now, or what has been: never a question of how things work. A pool by name, or a number, neither. */
const OWN_OR_PAST = /\b(?:my|mine|now|already|yet|just|last|latest|recent|did|was|were|went|got|has|had|done)\b|(?:^|\s)(?:내|제|방금|아까|지금|이미|아직|벌써)(?=\s)|\d|\bpool [a-z]\b/u;
/** A Korean past ending (았, 었, 했, 됐, 왔, ...): a syllable ending in ㅆ, other than 있 and 겠. */
export const koPast = (t: string) => [...t].some((c) => c >= "가" && c <= "힣" && (c.charCodeAt(0) - 0xac00) % 28 === 20 && c !== "있" && c !== "겠");

/** Every sentence asks how the platform works. ("어떻게 돌아가" is not one: it asks how things are going, too.) */
export function asksHow(text: string): boolean {
  const t = text.toLowerCase().replace(/uniswap v4/gu, "uniswap").replace(/\s+/gu, " ").trim();
  const sentences = t.split(/[?.!]+/u).map((s) => s.trim().replace(/^(?:hi|hey|hello|ok|so|안녕|안녕하세요)[, ]+/u, "")).filter((s) => s !== "");
  return sentences.length > 0 && sentences.every((s) => !OWN_OR_PAST.test(s) && !THE_ONE.test(s) && !koPast(s) && (HOW_EN.test(s) || HOW_KO.some((re) => re.test(s))));
}

/** The tool the words ask for; "short" when they speak of a swap but do not plainly ask for one; null when they ask for no read. */
export function askOf(text: string): Intent | "short" | null {
  const t = text.toLowerCase();
  // A transaction named is the one read, whatever else is said.
  const named = namedTx(text);
  const whyTx: Intent = { tool: "why_tx", input: named ? { hash: named } : {} };
  if (named && named.length > 42) return whyTx;
  const amount = amountOf(text);
  const why = /왜|why|how come|이유/u.test(t);
  if (asksHow(text)) return null;
  const tx = /거래|\btrade|\bswap|스왑|\btx\b|transaction/u.test(t);
  if (why && /취소|cancel|revert|되돌려졌|되돌아|fail|실패|거래|trade|swap|스왑/u.test(t)) return whyTx;
  const said = swapAsked(text);
  if (said && !why) return { tool: "swap_card", input: { amountUsdc: said, buyToken: "ETH" } };
  if ((tx && OUTCOME.test(t)) || /\bdid\s+i\s+(?:get|receive)|받았|받은\s*거/u.test(t)) return whyTx;
  if (/\d/u.test(t) && /usdc|달러/u.test(t) && (SWAP.test(t) || /eth|이더/u.test(t)) && !why) {
    return amount && !SWAP.test(t) && /^\W*(?:how\s+much\s+eth\b|.*(?:견적|\bquote\b))/u.test(t) ? { tool: "pools", input: { amountUsdc: amount } } : "short";
  }
  const want = (w: Want): Intent => ({ tool: "my_pool", input: { want: w } });
  const name = /pool\s*([a-z])\b/iu.exec(text)?.[1] ?? /\b([a-z])\s*풀/iu.exec(text)?.[1] ?? /풀\s*([a-z])(?![a-z])/iu.exec(text)?.[1];
  const whyPool: Intent = { tool: "why_pool", input: name ? { pool: `Pool ${name.toUpperCase()}` } : {} };
  if (why && /막|좁|narrow|block|mark|딱지|표시|풀|pool/u.test(t)) return whyPool;
  if (/다시\s*열|reopen|open (?:it )?again|(?:테스트|시험)(?!\s*(?:넷|망|usdc))|\btest\b(?!\s*usdc)/u.test(t)) return want("test");
  if (/되돌려|되돌리|set .*back|restore|원래대로/u.test(t)) return want("restore");
  if (/유동성|liquidity/u.test(t)) return want("liquidity");
  if (/수수료|fee/u.test(t) && /올려|올리|raise|10\s*%|인상/u.test(t)) return want("raise");
  if (/(?<![가-힣])막|좁혀|좁아|narrow|\bblocked|\bmark(?:ed|s)?\b|딱지|(?<![가-힣])표시/u.test(t)) return whyPool;
  const mine = /\bmy pool|(?<![가-힣])(?:내|제)\s*풀/u.test(t);
  // A pool's state, not opening one.
  if (/열려|열렸|\b(?:is|are)\b.*\bopen\b/u.test(t)) return mine ? want("where") : { tool: "pools", input: {} };
  if (mine || /풀\s*(?:을\s*)?(?:하나\s*)?열|open (?:a |my )?pool/u.test(t)) return want(/열|open/u.test(t) ? "open" : "where");
  if (/풀|pool|견적|quote/u.test(t)) return { tool: "pools", input: amount ? { amountUsdc: amount } : {} };
  if (HOW_IT_WENT.some((re) => re.test(t))) return whyTx;
  return SWAP.test(t) ? "short" : null;
}

/** The tool the words ask for; null when none, or when they leave out what it needs. */
export function intentOf(text: string): Intent | null {
  const ask = askOf(text);
  return ask === "short" ? null : ask;
}

/**
  What the server does when the model answered and no tool ran. Its words are shown ("words") only for a question of how the
  platform works; any other message is read from the chain, or gets what the chat can do ("help").
*/
export function planFor(text: string, recentTx: boolean): Intent | "short" | "words" | "help" {
  if (asksHow(text)) return "words";
  const named = namedTx(text);
  return askOf(text) ?? (named ? { tool: "why_tx", input: { hash: named } } : recentTx ? { tool: "why_tx", input: {} } : "help");
}
