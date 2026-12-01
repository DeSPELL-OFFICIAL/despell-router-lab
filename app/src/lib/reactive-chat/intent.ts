import type { ToolName, Want } from "./tools";

/*
  What the person's own words ask to be read, English or Korean. The model
  picks the tools; these words are read when it picked none, so that a
  question only the chain can answer is never answered without it. The
  scripted model picks by them too.
*/

export type Intent = { tool: ToolName; input: Record<string, unknown> };

const HEX64 = /0x[0-9a-f]{64}/iu;
/** Another coin, or nothing to do with the platform. */
const ELSEWHERE = /비트코인|bitcoin|\bbtc\b|\bsol(?:ana)?\b|도지|doge|\bpoem\b|(?:^|\s)시\s*(?:한\s*편|써|를\s*써)|날씨|weather|주식|stock/u;
/** How things work, or what would happen: a general question. */
const HOW = /\bhow\s+(?:does|do)\b|\bwhat\s+(?:is|are)\s+(?:a|an|reactive|poolguard|guardedswap|narrowed)\b|\bwhat\s+does\b.*\bmean\b|\bwhat\s+(?:happens|if)\b|어떻게|무슨\s*뜻|(?:이|가|란|게)\s*뭐(?:야|예요|에요|죠)/u;
/** ... unless it is about something particular, or how it is now. */
const PARTICULAR = /\b(?:(?:this|that)\s+(?:pool|swap|trade|transaction)|my|now|state|status|quote|look|doing)\b|(?<![가-힣])(?:내|제|이|그|저)\s*(?:풀|스왑|거래)|방금|아까|지금|상태|견적|됐|되었|(?:돼|되어)\s*있|\bpool\s*#?\s*(?:[a-z]\b|\d)|풀\s*[a-z](?![a-z])|(?<![a-z])[a-z]\s*풀/u;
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

/** The tool the words ask for; "short" when they speak of a swap but do not plainly ask for one; null when they ask for no read. */
export function askOf(text: string): Intent | "short" | null {
  const t = text.toLowerCase();
  if (ELSEWHERE.test(t)) return SWAP.test(t) ? "short" : null;
  const hash = HEX64.exec(text)?.[0];
  const amount = amountOf(text);
  const why = /왜|why|how come|이유/u.test(t);
  if (HOW.test(t) && !why && !hash && !amount && !PARTICULAR.test(t)) return null;
  const tx = /거래|\btrade|\bswap|스왑|\btx\b|transaction/u.test(t);
  if (hash || (why && /취소|cancel|revert|되돌려졌|되돌아|fail|실패|거래|trade|swap|스왑/u.test(t))) return { tool: "why_tx", input: hash ? { hash } : {} };
  const said = swapAsked(text);
  if (said && !why) return { tool: "swap_card", input: { amountUsdc: said, buyToken: "ETH" } };
  if ((tx && OUTCOME.test(t)) || /\bdid\s+i\s+(?:get|receive)|받았|받은\s*거/u.test(t)) return { tool: "why_tx", input: {} };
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
  if (HOW_IT_WENT.some((re) => re.test(t))) return { tool: "why_tx", input: {} };
  return SWAP.test(t) ? "short" : null;
}

/** The tool the words ask for; null when none, or when they leave out what it needs. */
export function intentOf(text: string): Intent | null {
  const ask = askOf(text);
  return ask === "short" ? null : ask;
}
