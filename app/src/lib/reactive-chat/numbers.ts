/*
  The values in a text, each with what it is of: "10 USDC" is not "10", and
  "2 s" is neither "change 2" nor "block 2". The model's words are held to
  the tools' sentences by these keys (claims.ts).
*/

const NUM = "(\\d(?:[\\d.,]*\\d)?)";

/** A number as one canonical string: "10", "10.0" and "10.00" are the same, "1,000" is a thousand. */
export function canonical(token: string): string | null {
  let t = token;
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(t)) t = t.replace(/,/gu, "");
  else if (/^\d+,\d+$/u.test(t)) t = t.replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/u.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  const w = whole.replace(/^0+(?=\d)/u, "");
  const f = frac.replace(/0+$/u, "");
  return f ? `${w}.${f}` : w;
}

type Kind = "hex" | "block" | "change" | "usdc" | "eth" | "%" | "dur";
export type Value = { kind: Kind; key: string };

/** Durations carry their unit in the key: "dur:s:2". */
const DURATIONS: readonly [string, RegExp][] = [
  ["ms", /^(?:ms|msecs?|milliseconds?|밀리초)$/iu],
  ["s", /^(?:s|secs?|seconds?|초)$/iu],
  ["min", /^(?:min|mins|minutes?|분)$/iu],
  ["h", /^(?:h|hrs?|hours?|시간)$/iu],
  ["d", /^(?:d|days?|일)$/iu],
  ["block", /^(?:blocks?|블록)$/iu],
];
const DURATION_WORDS = "milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|min|hours?|hrs?|h|days?|d|blocks?|밀리초|초|분|시간|일|블록";

const DURATION = {
  re: new RegExp(`${NUM}\\s*(${DURATION_WORDS})(?![A-Za-z])`, "giu"),
  read: (m: RegExpMatchArray): Value | null => {
    const unit = DURATIONS.find(([, re]) => re.test(m[2]))?.[0];
    const n = canonical(m[1]);
    return unit && n !== null ? { kind: "dur", key: `dur:${unit}:${n}` } : null;
  },
};
/** In this order: a number with its unit first, so "변화 2초" is a time and not change 2. */
const SHAPES: readonly { re: RegExp; read: (m: RegExpMatchArray) => Value | null }[] = [
  { re: /0x[0-9a-f]+(?:…[0-9a-f]+)?/giu, read: (m) => ({ kind: "hex", key: `hex:${m[0].toLowerCase()}` }) },
  DURATION,
  ...(["block", "change"] as const).map((kind) => ({
    re: new RegExp(`(?:\\b${kind}|${kind === "block" ? "블록" : "변경|변화"})\\s+(?:번호\\s+)?${NUM}`, "giu"),
    read: (m: RegExpMatchArray) => named(kind, m[1]),
  })),
  { re: new RegExp(`${NUM}\\s*(?:USDC(?![A-Za-z])|달러)`, "giu"), read: (m) => named("usdc", m[1]) },
  { re: new RegExp(`${NUM}\\s*(?:W?ETH(?![A-Za-z])|이더)`, "giu"), read: (m) => named("eth", m[1]) },
  { re: new RegExp(`${NUM}\\s*(?:%|퍼센트|percent(?![A-Za-z]))`, "giu"), read: (m) => named("%", m[1]) },
];
function named(kind: Kind, token: string): Value | null {
  const n = canonical(token);
  return n === null ? null : { kind, key: `${kind}:${n}` };
}

/** The stand-in for a value in the text `rest`: its place in `values`. */
export const valueMark = (i: number) => `${i}`;
export const VALUE_MARK = /(\d+)/gu;

/** The values in a text in order, and the text with each replaced by its mark. `odd`: a number that is of nothing known. */
export function valuesIn(text: string): { values: Value[]; rest: string; odd: boolean } {
  const found: { at: number; length: number; value: Value }[] = [];
  let odd = /[]/u.test(text);
  // A matched stretch is blanked, so that no later shape reads part of it.
  let left = text;
  for (const { re, read } of SHAPES) {
    left = left.replace(re, (...args) => {
      const m = args as unknown as RegExpMatchArray;
      const at = args.find((a, i) => i > 0 && typeof a === "number") as number;
      const value = read(m);
      if (value) found.push({ at, length: m[0].length, value });
      else odd = true;
      return "\u0000".repeat(m[0].length);
    });
  }
  if (/\p{N}/u.test(left)) odd = true;
  found.sort((a, b) => a.at - b.at);
  let rest = "";
  let from = 0;
  found.forEach((f, i) => {
    rest += `${text.slice(from, f.at)} ${valueMark(i)} `;
    from = f.at + f.length;
  });
  return { values: found.map((f) => f.value), rest: rest + text.slice(from), odd };
}
