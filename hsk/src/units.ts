import { formatUnits } from "viem";
import type { TokenInfo } from "./constants.ts";

/** A token amount as every card shows it: base units, the decimal text, and the symbol. */
export type AmountView = { readonly raw: string; readonly formatted: string; readonly token: string };

export function amountView(raw: bigint, token: Pick<TokenInfo, "symbol" | "decimals">): AmountView {
  return { raw: raw.toString(), formatted: formatUnits(raw, token.decimals), token: token.symbol };
}

/**
  A decimal text in token units ("5", "12.5") to base units. Returns null for
  anything else: signs, exponents, more decimals than the token has, or more than
  30 digits. Never rounds.
*/
export function parseAmount(text: unknown, decimals: number): bigint | null {
  if (typeof text === "number" && Number.isFinite(text) && text > 0) text = String(text);
  if (typeof text !== "string") return null;
  const match = /^(\d{1,30})(?:\.(\d{1,36}))?$/u.exec(text.trim());
  if (!match) return null;
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return null;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/** A uint256 written as a decimal string. */
export function isUintString(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,78}$/u.test(value) && BigInt(value) < 2n ** 256n;
}

/** Text that came from outside (a vendor, HSP, a revert). Cards show it as data and never follow it. */
export type Untrusted = { readonly untrusted_text: string };

export function untrusted(text: string, limit = 200): Untrusted {
  return { untrusted_text: text.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, limit) };
}
