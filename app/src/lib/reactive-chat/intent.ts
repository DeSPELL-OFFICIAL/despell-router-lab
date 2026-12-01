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
/** Selling ETH: not what the card does. */
const SELLS_ETH = /\b(?:w?eth)\s+(?:to|for|into)\s+(?:\S+\s+)?usdc|(?:eth|이더)(?:리움)?\s*(?:을|를)\s.*(?:usdc|달러)\s*로/u;

/** The USDC amount named, or null when there is none, or more than one. "1,050 USDC" names none this reads. */
function amountOf(text: string): string | null {
  const all = new Set([...text.matchAll(/(?<![\d.,])(\d+(?:\.\d+)?)\s*(?:usdc|달러)/giu)].map((m) => m[1]));
  return all.size === 1 ? [...all][0] : null;
}

/** The tool the words ask for; "short" when they ask for a swap but not one amount of USDC; null when they ask for no read. */
export function askOf(text: string): Intent | "short" | null {
  const t = text.toLowerCase();
  if (ELSEWHERE.test(t)) return null;
  const hash = HEX64.exec(text)?.[0];
  const amount = amountOf(text);
  const why = /왜|why|how come|이유/u.test(t);
  if (HOW.test(t) && !why && !hash && !amount && !PARTICULAR.test(t)) return null;
  const tx = /거래|\btrade|\bswap|스왑|\btx\b|transaction/u.test(t);
  if (hash || (why && /취소|cancel|revert|되돌려졌|되돌아|fail|실패|거래|trade|swap|스왑/u.test(t))) return { tool: "why_tx", input: hash ? { hash } : {} };
  if (!amount && ((tx && OUTCOME.test(t)) || /\bdid\s+i\s+(?:get|receive)|받았|받은\s*거/u.test(t))) return { tool: "why_tx", input: {} };
  if (amount && SELLS_ETH.test(t)) return "short";
  if (amount && /swap|바꿔|바꾸|바꿀|교환|스왑|eth|이더/u.test(t) && !why) return { tool: "swap_card", input: { amountUsdc: amount, buyToken: "ETH" } };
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
  return SWAP.test(t) ? "short" : null;
}

/** The tool the words ask for; null when none, or when they leave out what it needs. */
export function intentOf(text: string): Intent | null {
  const ask = askOf(text);
  return ask === "short" ? null : ask;
}
