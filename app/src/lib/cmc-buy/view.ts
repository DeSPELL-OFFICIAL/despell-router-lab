import { formatUnits, type Address } from "viem";
import type { BuyQuote } from "@despell-lab/cmc";
import type { Amount, CardCheck, CostItem, SignGate } from "@/components/sign-card/sign-card";
import { fmtUnits, short } from "@/lib/swap/format";
import type { Phase } from "@/lib/swap/view";
import type { BuyChain } from "./chains";
import { BUY_SLIPPAGE_PCT } from "./limits";
import type { BuyPlan, BuyStep } from "./plan";
import type { BuyWalletRead } from "./read";
import type { BuySimulation } from "./simulate";

/*
  Turns one buy's state into what the signing card shows. Pure: the same
  state always gives the same card.

  Once a plan exists, what leaves and the least that arrives are the plan's
  (the approval's exact amount, the swap's enforced minimum), and the sign
  button turns on only for a simulation of that very plan that passed
  (simulate.ts).
*/

/** The server's answer for one quote (actions.ts quoteWrapperBuy, status "ready"). */
export type QuoteReady = { quote: BuyQuote; referencePriceUsd: number; minValueUsd: number; spendUsd: number };

export type BuyCardState = {
  chain: BuyChain;
  /** The wrapper's symbol as the list shows it. */
  symbol: string;
  amountUsd: number;
  quote: QuoteReady | null;
  quoteError: string | null;
  /** The quote on screen can no longer be signed (it is about to expire). */
  quoteExpired: boolean;
  /** Unix seconds until which the quote can be signed, for the card's note. */
  quoteDeadline: number | null;
  account: Address | null;
  wallet: BuyWalletRead | null;
  prepError: string | null;
  /** The plan on screen is the previous one while the next is being built and simulated. */
  stale: boolean;
  plan: BuyPlan | null;
  /** Latest simulation; only counts when its planId is the plan's id. */
  simulation: BuySimulation | null;
  phase: Phase;
};

export type BuyCardView = {
  title: string;
  scope: string;
  status: { text: string; accent: boolean };
  sends?: Amount;
  receives?: Amount;
  route: { label: string | undefined; note?: string };
  cost: { total: string; items: CostItem[] };
  check: CardCheck;
  signLabel: string;
  simulation: SignGate["simulation"];
  busy: boolean;
  /**
   * Off until the page is reloaded (a released transaction, or signing that stopped on an unexpected error): what was
   * sent is not known, so the card cannot be closed or swapped for another amount to sign again.
   */
  held: boolean;
};

const usd = (v: number) => `$${v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(2)}`;
const fmtUsdc = (v: bigint, decimals: number) => fmtUnits(v, decimals, 6);
const fmtToken = (v: bigint, decimals: number) => fmtUnits(v, decimals, 8);
const fmtNative = (v: bigint) => fmtUnits(v, 18, 8);
/** How many times the simulated gas cost the wallet should hold in its chain's coin before the card lets it sign. */
const GAS_ROOM = 2;
const timeUtc = (unixSec: number) => `${new Date(unixSec * 1000).toISOString().slice(11, 19)} UTC`;

/** One line per signed transaction, in the order the wallet will ask. */
export function describeBuyStep(plan: BuyPlan, step: BuyStep, usdcDecimals: number): string {
  if (step.kind === "approve") return `USDC.approve: LI.FI Diamond ${short(plan.spender)} may spend ${fmtUsdc(plan.amountIn, usdcDecimals)} USDC`;
  return `LI.FI Diamond ${short(plan.spender)}: ${fmtUsdc(plan.amountIn, usdcDecimals)} USDC → at least ${fmtToken(plan.minOut, plan.token.decimals)} ${plan.token.symbol} to your address ${short(plan.account)}`;
}

function simulationState(state: BuyCardState): SignGate["simulation"] {
  if (!state.plan) return "none";
  if (state.phase.kind === "blocked") return "failed";
  const sim = state.simulation;
  if (!sim || sim.planId !== state.plan.id) return "pending";
  return sim.ok ? "passed" : "failed";
}

function check(state: BuyCardState, sim: SignGate["simulation"]): CardCheck {
  const { chain, plan, account, wallet, phase, quote, quoteError } = state;
  const native = chain.chain.nativeCurrency.symbol;
  if (phase.kind === "unconfirmed") {
    return {
      tone: "stop",
      title: "Sent, not confirmed yet",
      items: `· transaction ${phase.step + 1} of ${phase.total} · ${phase.hash.slice(0, 10)}… · check it before signing anything else`,
    };
  }
  if (phase.kind === "failed") return { tone: "stop", title: "Transaction failed", items: `· ${phase.reason}` };
  if (phase.kind === "blocked") {
    return { tone: "stop", title: phase.at === undefined ? "Reload the page to sign again" : "Stopped before signing", items: `· ${phase.reason}` };
  }
  if (!account) return { tone: "plain", title: "Connect a wallet to get a quote for it", items: "· the route is built for your address · nothing is sent until you sign" };
  if (quoteError && !quote) return { tone: "stop", title: "No quote", items: `· ${quoteError}` };
  if (!quote) return { tone: "plain", title: "Getting a quote from LI.FI…" };
  if (state.quoteExpired && phase.kind !== "signing" && phase.kind !== "done") {
    return { tone: "partial", title: "This quote expired", items: "· get a new quote before signing" };
  }
  // Before the plan's own error: a short balance is the reason a plan cannot be built, said plainly.
  const amountIn = BigInt(quote.quote.pay.amount);
  if (wallet && wallet.usdcBalance < amountIn && phase.kind !== "done") {
    return { tone: "stop", title: "Not enough USDC", items: `· you have ${fmtUsdc(wallet.usdcBalance, chain.usdc.decimals)}, this buy needs ${fmtUsdc(amountIn, chain.usdc.decimals)}` };
  }
  if (state.prepError && !plan) return { tone: "stop", title: "Could not prepare the transactions", items: `· ${state.prepError}` };
  if (!plan) return { tone: "plain", title: "Reading your wallet…" };

  const simResult = state.simulation;
  const detail: [string, string][] = [
    ["Wallet", short(plan.account)],
    ["Chain", `${chain.name} · ${chain.id} · mainnet`],
    ...plan.steps.map((s, i): [string, string] => [`Sign ${i + 1}/${plan.steps.length}`, describeBuyStep(plan, s, chain.usdc.decimals)]),
    ["Value", `0 ${native} in every transaction`],
    ["Token", `${plan.token.symbol} ${plan.token.address}`],
    ["Quote", `LI.FI · ${quote.quote.toolName} · signable until ${timeUtc(plan.deadline - 60)}`],
  ];
  if (simResult?.ok && simResult.planId === plan.id) {
    detail.push([
      "Simulated",
      `−${fmtUsdc(-simResult.usdcDelta, chain.usdc.decimals)} USDC · +${fmtToken(simResult.tokenDelta, plan.token.decimals)} ${plan.token.symbol} · block ${simResult.block}`,
    ]);
  }
  if (sim === "pending") return { tone: "plain", title: "Simulating your transactions…", detail };
  if (sim === "failed" && simResult && !simResult.ok) return { tone: "stop", title: "Simulation failed", items: `· ${simResult.reason}`, detail };
  // The simulated gas at today's price leaves out an L2's L1 data fee (Base, Arbitrum) and any rise before the wallet
  // signs: the card wants twice that in the wallet.
  const gasRoom = simResult?.ok ? simResult.gas * simResult.gasPrice * BigInt(GAS_ROOM) : BigInt(0);
  if (simResult?.ok && wallet && phase.kind !== "done" && wallet.nativeBalance < gasRoom) {
    return { tone: "stop", title: `Not enough ${native} for gas`, items: `· you have ${fmtNative(wallet.nativeBalance)} ${native}, keep about ${fmtNative(gasRoom)} ${native} for these transactions`, detail };
  }
  const items = [
    "· min received",
    "· goes to your address",
    "· only LI.FI's Diamond",
    plan.steps.some((s) => s.kind === "approve") ? `· approves ${fmtUsdc(plan.amountIn, chain.usdc.decimals)} USDC only` : "· no new approval",
  ].join(" ");
  const title = phase.kind === "signing" ? `Signing ${phase.step + 1} of ${phase.total}` : phase.kind === "done" ? "Signed and confirmed" : "Passed simulation";
  return { tone: "ok", title, items, detail };
}

export function buyCardView(state: BuyCardState): BuyCardView {
  const { chain, plan, quote, phase, wallet, symbol } = state;
  const sim = simulationState(state);
  const native = chain.chain.nativeCurrency.symbol;

  const amountIn = plan ? plan.amountIn : quote ? BigInt(quote.quote.pay.amount) : null;
  const sends: Amount | undefined =
    amountIn === null
      ? { amount: `−${state.amountUsd}`, token: "USDC", chain: chain.name }
      : {
          amount: `−${fmtUsdc(amountIn, chain.usdc.decimals)}`,
          token: "USDC",
          chain: chain.name,
          note: wallet && phase.kind !== "done" ? `you have ${fmtUsdc(wallet.usdcBalance, chain.usdc.decimals)}` : undefined,
        };

  let receives: Amount | undefined;
  const q = quote?.quote;
  if (q) {
    const decimals = plan ? plan.token.decimals : q.receive.decimals;
    const expected = plan ? plan.expectedOut : BigInt(q.receive.amount);
    const min = plan ? plan.minOut : BigInt(q.receive.minAmount);
    const expectedUsd = Number(formatUnits(expected, decimals)) * quote.referencePriceUsd;
    // No chain name here (the head says it): the note is long enough.
    receives = { amount: `+${fmtToken(expected, decimals)}`, token: symbol, note: `min ${fmtToken(min, decimals)} · ≈ ${usd(expectedUsd)} CMC` };
  } else if (state.quoteError) {
    receives = { amount: "—", token: "" };
  }

  const items: CostItem[] = [];
  const simResult = state.simulation;
  const simOk = simResult?.ok && plan && simResult.planId === plan.id ? simResult : null;
  if (simOk) items.push({ label: `Gas, ${plan!.steps.length} transaction${plan!.steps.length > 1 ? "s" : ""} (simulated)`, value: `${fmtNative(simOk.gas * simOk.gasPrice)} ${native}` });
  if (q) {
    items.push({ label: "Swap gas, LI.FI estimate", value: usd(q.gasUsd) });
    items.push({ label: "Fees inside the quote", value: usd(q.feeUsd) });
    if (q.extraFeeUsd > 0) items.push({ label: "Fees on top", value: usd(q.extraFeeUsd) });
    items.push({ label: "Slippage allowed", value: `${BUY_SLIPPAGE_PCT}%` });
  }
  items.push({ label: "DeSpell fee", value: "none" });

  const steps = plan?.steps.length ?? 0;
  const signLabel =
    phase.kind === "signing"
      ? phase.waiting === "wallet"
        ? "Confirm in your wallet…"
        : phase.waiting === "chain"
          ? "Waiting for the block…"
          : "Simulating…"
      : steps > 1
        ? `Approve and buy · ${steps} signatures`
        : `Buy ${symbol}`;

  const status =
    phase.kind === "signing"
      ? { text: `Sign ${phase.step + 1}/${phase.total}`, accent: true }
      : phase.kind === "done"
        ? { text: "Received", accent: true }
        : phase.kind === "unconfirmed"
          ? { text: "Not confirmed", accent: false }
          : { text: "Mainnet · real funds", accent: false };

  return {
    title: `USDC → ${symbol}`,
    scope: `· ${chain.name}`,
    status,
    sends,
    receives,
    route: { label: q ? `LI.FI · ${q.toolName}` : state.quoteError ? "None" : undefined, note: q ? "same chain" : undefined },
    // The card writes "≈" before the total itself (sign-card.tsx CostFold).
    cost: { total: simOk ? `${fmtNative(simOk.gas * simOk.gasPrice)} ${native} gas` : q ? usd(q.gasUsd + q.extraFeeUsd) : "—", items },
    check: check(state, sim),
    signLabel,
    simulation: sim === "passed" && (state.stale || state.quoteExpired) ? "pending" : sim,
    busy: phase.kind === "signing" || phase.kind === "unconfirmed",
    held: phase.kind === "blocked" && phase.at === undefined,
  };
}
