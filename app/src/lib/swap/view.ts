import { isAddressEqual, type Address, type Hex } from "viem";
import type { Amount, CardCheck, CostItem, SignGate } from "@/components/sign-card/sign-card";
import { isMainnet, nativeCoin, tokenIn, v4Pool, X_LAYER_ID, type SwapChain } from "./chains";
import { decodePlan, decodeStep, type DecodedPlan, type DecodedStep } from "./decode";
import { fmtEth, fmtFee, fmtTime, fmtUsdc, short } from "./format";
import { minOutFor, type Quote, type SwapPlan } from "./plan";
import type { Simulation } from "./read";

/*
  Turns one swap's state into what the signing card shows. Pure: the same
  state always gives the same card, which is what the tests pin down.

  Once a plan exists, every amount, address and approval on the card is read
  from the plan's decoded transactions (decode.ts), not from the numbers the
  plan was built from.
*/

export type Phase =
  | { kind: "idle" }
  | { kind: "signing"; step: number; total: number; waiting: "simulating" | "wallet" | "chain" }
  /**
   * Signing stopped. With `at`, the card returns to idle once a plan simulated after `at` is on screen.
   * Without it, the card stays off until the page is reloaded (an unconfirmed transaction was released).
   */
  | { kind: "blocked"; reason: string; at?: number }
  /** The wallet returned a hash but its receipt could not be read (RPC error, timeout). Nothing new may be signed. */
  | { kind: "unconfirmed"; step: number; total: number; hash: Hex; nonce: number | null }
  | { kind: "done"; hash: Hex; received: bigint | null; block: bigint }
  | { kind: "failed"; hash: Hex | null; reason: string };

/**
  A contest's own check on this card (a pool left out, a circuit that must
  agree with the server, a held card). Fail-closed: a page passes "pending"
  while its check runs, and only "ok" lets the sign button turn on. A page
  with no check of its own passes NO_CONTEST_CHECK explicitly.
*/
export type ContestGate =
  | { state: "ok" }
  | { state: "pending"; label: string }
  | { state: "hold"; title: string; items?: string };

export const NO_CONTEST_CHECK: ContestGate = { state: "ok" };

/** The phase the card shows: a blocked phase with `at` lifts once a plan prepared after it is on screen. */
export function effectivePhase(phase: Phase, preparedAt: number): Phase {
  return phase.kind === "blocked" && phase.at !== undefined && preparedAt > phase.at ? { kind: "idle" } : phase;
}

/** Why a contest gate stops signing, or null when it allows it. */
export function gateStopReason(gate: ContestGate): string | null {
  return gate.state === "ok" ? null : gate.state === "pending" ? `waiting for ${gate.label}` : `held: ${gate.title}`;
}

export type CardState = {
  chain: SwapChain;
  amountIn: bigint;
  quote: Quote | null;
  quoteError: string | null;
  /** Reading the wallet or building the plan failed (and there is nothing earlier to show). */
  prepError?: string | null;
  /** The plan on screen is the previous one while the next is being built and simulated. */
  stale?: boolean;
  account: Address | null;
  balances: { usdc: bigint; eth: bigint } | null;
  plan: SwapPlan | null;
  /** Latest simulation; only counts when its planId is the plan's id. */
  simulation: Simulation | null;
  phase: Phase;
  gate: ContestGate;
};

export type CardView = {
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
  decoded: DecodedPlan | null;
};

/**
 * The route line. On Base Sepolia it names the pool: the one the signed bytes swap through once there is a plan,
 * else the one the quote is for. With no quote and an error, there is no route to name.
 */
function routeLabel(state: CardState, decoded: DecodedPlan | null): string | undefined {
  const { chain, quote, quoteError } = state;
  if (chain.id === X_LAYER_ID) return `Uniswap v3 · WOKB/${chain.tokenIn.symbol}`;
  if (chain.dex === "uniswap-v3") return "Uniswap v3 · WETH/USDC (Mock)";
  const pool = v4Pool(chain, decoded ? decoded.swap.pool : quote?.pool);
  if (pool) return `Uniswap v4 · ETH/USDC ${pool.label}`;
  return quoteError ? "None" : undefined;
}

function contractName(chain: SwapChain, address: Address): string {
  if (isAddressEqual(address, tokenIn(chain).address)) return tokenIn(chain).symbol;
  if (chain.dex === "uniswap-v4") {
    if (isAddressEqual(address, chain.permit2)) return "Permit2";
    if (isAddressEqual(address, chain.universalRouter)) return "Universal Router";
  } else if (isAddressEqual(address, chain.swapRouter02)) return "SwapRouter02";
  return "unknown contract";
}

/** One line per signed transaction, in the order the wallet will ask. */
export function describeStep(chain: SwapChain, step: DecodedStep, account: Address): string {
  const t = tokenIn(chain).symbol;
  switch (step.kind) {
    case "approve":
      return `${t}.approve: ${contractName(chain, step.spender)} ${short(step.spender)} may spend ${fmtUsdc(step.amount)} ${t}`;
    case "permit2-approve":
      return `Permit2.approve: ${contractName(chain, step.spender)} ${short(step.spender)} may pull ${fmtUsdc(step.amount)} ${t} until ${fmtTime(step.expiration)}`;
    case "swap": {
      const to = isAddressEqual(step.recipient, account) ? `your address ${short(step.recipient)}` : `${short(step.recipient)} (not you)`;
      return `${contractName(chain, step.to)} ${short(step.to)}: ${fmtUsdc(step.amountIn)} ${t} → at least ${fmtEth(step.minOut)} ${nativeCoin(chain).symbol} to ${to}, by ${fmtTime(step.deadline)}`;
    }
  }
}

/**
 * The approvals among a plan's first `confirmed` transactions, one line each: what stays approved
 * when signing stops part-way. The next plan reads these allowances and skips those steps.
 */
export function confirmedApprovals(chain: SwapChain, plan: SwapPlan, confirmed: number): string[] {
  return plan.steps
    .slice(0, confirmed)
    .filter((s) => s.kind !== "swap")
    .map((s) => describeStep(chain, decodeStep(chain, s), plan.account));
}

/** The simulation of the plan on screen. The sign gate additionally treats a stale plan as pending. */
function simulationState(state: CardState): SignGate["simulation"] {
  if (!state.plan) return "none";
  if (state.phase.kind === "blocked") return "failed";
  const sim = state.simulation;
  if (!sim || sim.planId !== state.plan.id) return "pending";
  return sim.ok ? "passed" : "failed";
}

function check(state: CardState, decoded: DecodedPlan | null, decodeError: string | null, sim: SignGate["simulation"]): CardCheck {
  const { chain, plan, account, balances, phase, gate, quote, quoteError } = state;
  const token = tokenIn(chain);
  const coin = nativeCoin(chain).symbol;
  // What already happened to a sent transaction outranks a contest's hold: the user must still see it.
  if (phase.kind === "unconfirmed") {
    return {
      tone: "stop",
      title: "Sent, not confirmed yet",
      items: `· transaction ${phase.step + 1} of ${phase.total} · ${phase.hash.slice(0, 10)}… · check it before signing anything else`,
    };
  }
  if (phase.kind === "failed") return { tone: "stop", title: "Transaction failed", items: `· ${phase.reason}` };
  if (gate.state === "hold" && phase.kind !== "done") return { tone: "stop", title: gate.title, items: gate.items };
  if (phase.kind === "blocked") {
    // Without `at`, a sent transaction was released by [Check again] and the card is off until reload.
    return { tone: "stop", title: phase.at === undefined ? "Released: reload to sign again" : "Stopped before signing", items: `· ${phase.reason}` };
  }
  if (decodeError) return { tone: "stop", title: "These transactions do not match the card", items: `· ${decodeError}` };
  if (quoteError && !quote) return { tone: "stop", title: "No quote", items: `· ${quoteError}` };
  if (!quote) return { tone: "plain", title: "Getting a quote…" };
  if (!account) return { tone: "plain", title: "Connect a wallet to simulate this swap", items: "· nothing is sent until you sign" };
  if (state.prepError && !plan) return { tone: "stop", title: "Could not prepare the transactions", items: `· ${state.prepError}` };
  if (balances && balances.usdc < state.amountIn) {
    return { tone: "stop", title: `Not enough ${token.label}`, items: `· you have ${fmtUsdc(balances.usdc)}, the swap needs ${fmtUsdc(state.amountIn)}` };
  }
  if (!plan || !decoded) return { tone: "plain", title: "Reading your wallet…" };

  const simResult = state.simulation;
  const detail: [string, string][] = [
    ["Wallet", short(plan.account)],
    ["Chain", `${chain.name} · ${chain.id}`],
    ...decoded.steps.map((s, i): [string, string] => [`Sign ${i + 1}/${decoded.steps.length}`, describeStep(chain, s, plan.account)]),
    ["Value", decoded.steps.every((s) => s.value === 0n) ? `0 ${coin} in every transaction` : `sends ${coin}`],
  ];
  if (simResult?.ok && simResult.planId === plan.id) {
    detail.push(["Simulated", `−${fmtUsdc(-simResult.usdcDelta)} ${token.symbol} · +${fmtEth(simResult.ethDelta)} ${coin} · block ${simResult.block}`]);
  }
  if (gate.state === "pending") return { tone: "plain", title: `Waiting for ${gate.label}`, detail };
  if (sim === "pending") return { tone: "plain", title: "Simulating your transactions…", detail };
  if (sim === "failed" && simResult && !simResult.ok) return { tone: "stop", title: "Simulation failed", items: `· ${simResult.reason}`, detail };
  if (simResult?.ok && balances && balances.eth < simResult.gas * simResult.gasPrice) {
    return { tone: "stop", title: `Not enough ${coin} for gas`, items: `· you have ${fmtEth(balances.eth)} ${coin}`, detail };
  }
  const approvals = decoded.steps.filter((s) => s.kind !== "swap").length;
  const items = [
    "· min received",
    isAddressEqual(decoded.swap.recipient, plan.account) ? "· goes to your address" : "· goes to ANOTHER address",
    approvals > 0 ? `· approves ${fmtUsdc(decoded.swap.amountIn)} ${token.symbol} only` : "· no new approval",
  ].join(" ");
  const title = phase.kind === "signing" ? `Signing ${phase.step + 1} of ${phase.total}` : phase.kind === "done" ? "Signed and confirmed" : "Passed simulation";
  return { tone: "ok", title, items, detail };
}

export function cardView(state: CardState): CardView {
  const { chain, plan, quote, phase, balances } = state;
  let decoded: DecodedPlan | null = null;
  let decodeError: string | null = null;
  if (plan) {
    try {
      decoded = decodePlan(chain, plan.steps);
      if (!isAddressEqual(decoded.swap.recipient, plan.account)) {
        decodeError = `the swap pays ${short(decoded.swap.recipient)}, not the signer ${short(plan.account)}`;
        decoded = null;
      }
    } catch (error) {
      decodeError = error instanceof Error ? error.message : String(error);
      decoded = null;
    }
  }
  const sim = simulationState(state);
  const token = tokenIn(chain);
  const coin = nativeCoin(chain).symbol;

  const amountIn = decoded ? decoded.swap.amountIn : state.amountIn;
  const sends: Amount = {
    amount: `−${fmtUsdc(amountIn)}`,
    token: token.symbol,
    // After signing, the balance read before it is no longer true, so it is not shown.
    note: balances && phase.kind !== "done" ? `you have ${fmtUsdc(balances.usdc)}` : token.label !== token.symbol ? token.label : undefined,
  };

  let receives: Amount | undefined;
  if (decoded && plan) {
    receives = { amount: `+${fmtEth(plan.expectedOut)}`, token: coin, note: `min ${fmtEth(decoded.swap.minOut)}` };
  } else if (quote && !plan) {
    receives = { amount: `+${fmtEth(quote.expectedOut)}`, token: coin, note: `min ${fmtEth(minOutFor(quote.expectedOut))}` };
  } else if (state.quoteError && !plan) {
    // Nothing is coming: say so instead of leaving the row in its loading look.
    receives = { amount: "—", token: "" };
  }

  const items: CostItem[] = [];
  const simResult = state.simulation;
  const simOk = simResult?.ok && plan && simResult.planId === plan.id ? simResult : null;
  if (simOk) items.push({ label: `Gas, ${plan!.steps.length} transaction${plan!.steps.length > 1 ? "s" : ""} (simulated)`, value: `${fmtEth(simOk.gas * simOk.gasPrice)} ${coin}` });
  if (quote) items.push({ label: `Pool fee ${fmtFee(quote.lpFee)}`, value: `${fmtUsdc((amountIn * BigInt(quote.lpFee)) / 1_000_000n)} ${token.symbol}` });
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
        ? `Approve and swap · ${steps} signatures`
        : "Swap";

  const status =
    phase.kind === "signing"
      ? { text: `Sign ${phase.step + 1}/${phase.total}`, accent: true }
      : phase.kind === "done"
        ? { text: "Received", accent: true }
        : phase.kind === "unconfirmed"
          ? { text: "Not confirmed", accent: false }
          : { text: isMainnet(chain) ? "Mainnet" : "Test network", accent: false };

  return {
    title: `${token.symbol} → ${coin}`,
    scope: `· ${chain.name}`,
    status,
    sends,
    receives,
    route: { label: routeLabel(state, decoded), note: quote ? `fee ${fmtFee(quote.lpFee)}` : undefined },
    cost: { total: simOk ? `${fmtEth(simOk.gas * simOk.gasPrice)} ${coin} gas` : "—", items },
    check: check(state, decoded, decodeError, sim),
    signLabel,
    simulation: sim === "passed" && state.stale ? "pending" : sim,
    busy: phase.kind === "signing" || phase.kind === "unconfirmed",
    decoded,
  };
}
