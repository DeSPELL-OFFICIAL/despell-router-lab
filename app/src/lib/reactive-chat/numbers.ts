/*
  The model's words may hold no number the chain did not give. Every number
  and every hex value in its answer must also be in what the tools read in
  this answer, in the person's own messages, or in our instructions. Anything
  else is taken as made up, and the server's own words replace the answer.
*/

const HEX = /0x[0-9a-f]+/giu;
/** "10", "0.05", "1,000.5", "1.000,5": digits with separators; the separators are read below. */
const NUMBER = /\d+(?:[.,]\d+)*/gu;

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

export type Found = { hex: string[]; numbers: string[] };

/** The hex values and numbers in a text, numbers canonical. A number that cannot be read is kept as written, so it never matches. */
export function numbersIn(text: string): Found {
  const hex = (text.match(HEX) ?? []).map((h) => h.toLowerCase());
  const rest = text.replace(HEX, " ");
  const numbers = (rest.match(NUMBER) ?? []).map((n) => canonical(n) ?? `?${n}`);
  return { hex, numbers };
}

/** Everything the answer may use. `sources`: the tools' results, the person's messages, the instructions. */
export function allowedFrom(sources: readonly string[]): { text: string; numbers: Set<string> } {
  const text = sources.join("\n").toLowerCase();
  const numbers = new Set<string>();
  for (const s of sources) for (const n of numbersIn(s).numbers) numbers.add(n);
  return { text, numbers };
}

/** The numbers and hex values in `answer` that none of the sources has; empty when it is clean. */
export function madeUp(answer: string, allowed: { text: string; numbers: Set<string> }): string[] {
  const { hex, numbers } = numbersIn(answer);
  return [...hex.filter((h) => !allowed.text.includes(h)), ...numbers.filter((n) => !allowed.numbers.has(n))];
}
