import { firstLine, isUserRejection } from "@/lib/swap/outcome";
import { CHAIN_NAME } from "./platform";

/*
  Everything that can go wrong around a signature or a read, and the one
  thing to do next. A problem never guesses: what it cannot name it quotes.
*/

export const ETH_FAUCET = { href: "https://portal.cdp.coinbase.com/products/faucet", label: "Base Sepolia faucet" } as const;
export const USDC_FAUCET = { href: "https://faucet.circle.com", label: "Circle faucet" } as const;

export type ProblemKind = "declined" | "no-gas" | "no-usdc" | "rpc" | "wrong-network" | "other";

export type Problem = {
  kind: ProblemKind;
  title: string;
  /** What to do next. One sentence. */
  next: string;
  link?: { href: string; label: string };
};

/** Every message in an error's cause chain, so a wrapped RPC answer is still recognised. */
function messages(error: unknown): string {
  const out: string[] = [];
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    const { name, message, shortMessage, details } = e as Record<string, unknown>;
    for (const part of [name, shortMessage, details, message]) if (typeof part === "string") out.push(part);
  }
  if (out.length === 0) out.push(String(error));
  return out.join(" · ");
}

export function problemOf(error: unknown, doing: "reading" | "signing"): Problem {
  if (isUserRejection(error)) {
    return { kind: "declined", title: "Declined in your wallet", next: "Nothing was sent. Press the button again when you are ready." };
  }
  const text = messages(error);
  if (/insufficient funds|InsufficientFundsError|exceeds the balance of the account|gas required exceeds allowance/iu.test(text)) {
    return { kind: "no-gas", title: "Not enough ETH on Base Sepolia", next: "Get test ETH for this wallet, then press the button again.", link: ETH_FAUCET };
  }
  if (/ChainMismatchError|does not match the target chain|chain mismatch|wrong network/iu.test(text)) {
    return { kind: "wrong-network", title: "Your wallet is on another network", next: `Switch your wallet to ${CHAIN_NAME}, then press the button again.` };
  }
  if (/\b429\b|rate limit|too many requests/iu.test(text)) {
    return { kind: "rpc", title: `${CHAIN_NAME}'s public RPC is limiting requests`, next: doing === "reading" ? "The page reads again by itself in a few seconds." : "Nothing was sent. Wait a few seconds and press the button again." };
  }
  if (/HttpRequestError|TimeoutError|fetch failed|Failed to fetch|timed out|network error|\b50[0-9]\b|ECONN|aborted/iu.test(text)) {
    return { kind: "rpc", title: `Could not reach ${CHAIN_NAME}`, next: doing === "reading" ? "The page reads again by itself in a few seconds." : "Check your connection. If your wallet shows a transaction, wait for it before pressing the button again." };
  }
  return { kind: "other", title: firstLine(error).slice(0, 160), next: doing === "reading" ? "The page reads again by itself in a few seconds." : "Nothing is known to have been sent. Check your wallet's activity before trying again." };
}

export function notEnoughUsdc(have: string, need: string): Problem {
  return { kind: "no-usdc", title: "Not enough test USDC", next: `You have ${have} USDC and this swap needs ${need}. Get test USDC, then come back.`, link: USDC_FAUCET };
}

export function notEnoughEth(have: string, need: string): Problem {
  return { kind: "no-gas", title: "Not enough test ETH", next: `You have ${have} ETH and this needs about ${need}. Get test ETH, then come back.`, link: ETH_FAUCET };
}
