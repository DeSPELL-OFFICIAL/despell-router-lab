import type { CardCheck, CostItem, SignGate } from "@/components/sign-card/sign-card";
import { fmtEth, fmtTime, short } from "@/lib/swap/format";
import type { ContestGate } from "@/lib/swap/view";
import { cancelledLine, errorText } from "./error-text";
import type { Facts, Plan } from "./plan";
import { CHAIN_NAME } from "./platform";
import type { Problem } from "./problems";
import type { RevertVerdict } from "./revert";
import { statusName } from "./status";
import type { RunPhase } from "./run";
import type { Failed, Simulated } from "./simulate";

/*
  The parts of a signing card every action shares: which check box to show,
  the status pill, the cost, and whether the button may turn on. Pure.

  The order is fail-closed: what stops the card is looked at first, and the
  "ok" box appears only when the exact transactions on the card were decoded
  and simulated.
*/

export type Prepared<F extends Facts = Facts> = { plan: Plan<F>; sim: Simulated };

export type Shared = {
  phase: RunPhase;
  gate: ContestGate;
  connected: boolean;
  /** A coin the wallet lacks, found before simulating. */
  lacks: Problem | null;
  prepared: Prepared | null;
  /** Why the plan could not be built or read back. */
  prepError: Problem | null;
  /** `prepared` is the previous plan while the next is being built. */
  stale: boolean;
};

export type CheckParts = { ok: { title: string; items: string }; detail: readonly (readonly [string, string])[] };

export function simulationState(s: Shared): SignGate["simulation"] {
  if (!s.prepared) return s.prepError ? "failed" : "none";
  if (s.stale) return "pending";
  return s.prepared.sim.ok && s.prepared.sim.planId === s.prepared.plan.id ? "passed" : "failed";
}

const stop = (p: Problem): CardCheck => ({ tone: "stop", title: p.title, items: `· ${p.next}` });

export function checkFor(s: Shared, parts: () => CheckParts): CardCheck {
  const { phase, gate, prepared } = s;
  if (phase.kind === "blocked") return stop(phase.problem);
  if (phase.kind === "unconfirmed") return { tone: "partial", title: "Sent, not confirmed yet", items: "· check it again before signing anything else" };
  if (phase.kind === "idle" && gate.state === "hold") return { tone: "stop", title: gate.title, items: gate.items };
  if (phase.kind === "idle" && gate.state === "pending") return { tone: "plain", title: `Waiting for ${gate.label}` };
  if (!s.connected && phase.kind === "idle") return { tone: "plain", title: "Connect a wallet to check the exact transaction" };
  if (s.lacks && phase.kind === "idle") return stop(s.lacks);
  if (s.prepError) return stop(s.prepError);
  if (!prepared) return { tone: "plain", title: "Checking the exact transaction" };
  let read: CheckParts;
  try {
    read = parts();
  } catch (error) {
    return { tone: "stop", title: "These transactions do not match the card", items: `· ${error instanceof Error ? error.message : String(error)}` };
  }
  const { sim } = prepared;
  if (!sim.ok) {
    if (sim.kind === "unread") return { tone: "partial", title: "Could not check this transaction", items: `· ${sim.reason}`, detail: read.detail };
    if (sim.error) {
      const t = errorText(sim.error);
      return { tone: "stop", title: t.title, items: `· ${sim.error.name} · ${t.next}`, detail: read.detail };
    }
    return { tone: "stop", title: "This transaction would fail", items: `· ${sim.reason}`, detail: read.detail };
  }
  if (s.stale && phase.kind === "idle") return { tone: "plain", title: "Checking the new quote" };
  return { tone: "ok", title: read.ok.title, items: read.ok.items, detail: read.detail };
}

/** The last part of every card's details: who signs, until when, and what the simulation ran on. */
export function commonDetail({ plan, sim }: Prepared, deadlineOnChain: boolean): (readonly [string, string])[] {
  return [
    ["From", plan.account],
    ["Chain", CHAIN_NAME],
    ["Deadline", `${fmtTime(plan.deadline)}${deadlineOnChain ? "" : " (this page's; the call has none)"}`],
    ["Simulated", sim.ok ? `block ${sim.block}` : "did not pass"],
  ];
}

const NO_ESTIMATE: Record<Failed["kind"], string> = {
  unread: "none: the chain could not be read",
  revert: "none: the simulation was refused",
  moves: "none: the simulation did not match the plan",
};

export function costOf(prepared: Prepared | null, more: readonly CostItem[] = []): { total: string; items: CostItem[] } {
  // Without a passed simulation there is no gas estimate: the card says so and why, never a bare dash.
  if (!prepared) return { total: "not estimated yet", items: [{ label: "Network fee", value: "after the simulation" }, ...more] };
  if (!prepared.sim.ok) {
    return { total: "not estimated", items: [{ label: "Network fee", value: NO_ESTIMATE[prepared.sim.kind] }, ...more] };
  }
  const { gas, gasPrice } = prepared.sim;
  const used = gas.reduce((a, b) => a + b, 0n);
  const cost = used * gasPrice;
  return {
    total: feeText(cost),
    items: [
      { label: `Network fee for ${gas.length === 1 ? "one transaction" : `${gas.length} transactions`} (the L1 data fee comes on top)`, value: feeText(cost) },
      ...more,
    ],
  };
}

/** ETH the wallet needs for the plan: its gas at twice the estimate, and what it sends. */
export function ethNeeded({ plan, sim }: Prepared): bigint {
  const value = plan.steps.reduce((sum, s) => sum + s.tx.value, 0n);
  if (!sim.ok) return value;
  return value + sim.gas.reduce((a, b) => a + b, 0n) * sim.gasPrice * 2n;
}

/** WatchTank's TOP_UP_GAS (contracts 0b46765): every deposit needs this much gas left, or it reverts with NeedMoreGas. */
export const TANK_GAS_LEFT = 420_000n;
/** Room for it on top of what the call used in the simulation: the tank gets at most 63/64 of what is left. */
const DEPOSIT_ROOM = 450_000n;
/**
 * And never under these: reactive/platform-interface.md (contracts 843aa0a, test_visit_setsTheGasLimits) asks a wallet
 * for eth_estimateGas or at least 700k for openPool and 600k for setFee. Measured on a fork: 569k and 482k.
 */
const DEPOSIT_FLOOR = { open: 700_000n, fee: 600_000n } as const;

/**
 * Gas limits for the wallet, so it does not estimate again and refuse a transaction the contract should judge. Opening a
 * pool or changing a fee pays the watch fee into the tank, which refuses a deposit left with less than TANK_GAS_LEFT
 * (the simulation ran with a block's gas, so its gas used does not show that need): those get room for it. The fee
 * shown is the gas used, not these limits.
 */
export function gasLimits({ plan, sim }: Prepared): (bigint | undefined)[] {
  if (!sim.ok) return plan.steps.map(() => undefined);
  const { action } = plan.facts;
  const floor = action === "open" || action === "fee" ? DEPOSIT_FLOOR[action] : null;
  return sim.gas.map((g) => {
    const limit = (g * 3n) / 2n + 60_000n + (floor ? DEPOSIT_ROOM : 0n);
    return floor && limit < floor ? floor : limit;
  });
}

export function statusPill(phase: RunPhase, idle: string): { text: string; accent: boolean } {
  switch (phase.kind) {
    case "signing": {
      const of = phase.total > 1 ? ` ${phase.step + 1}/${phase.total}` : "";
      if (phase.waiting === "simulating") return { text: `Checking again${of}`, accent: true };
      return phase.waiting === "wallet" ? { text: `Sign in your wallet${of}`, accent: true } : { text: `Confirming${of}`, accent: true };
    }
    case "unconfirmed":
      return { text: "Not confirmed", accent: false };
    case "reverted":
      return { text: "Reverted", accent: false };
    case "done":
      return { text: "Confirmed", accent: true };
    default:
      return { text: idle, accent: false };
  }
}

export const toYou = (account: string) => `to your wallet ${short(account as `0x${string}`)}`;

/** The check box after a transaction reverted. "Cancelled: the pool just changed" only on the contract's own error. */
export function revertedBox(ran: { verdict: RevertVerdict | null; gasSpent: bigint | null } | null, refusing = false): CardCheck {
  const gas = ran?.gasSpent ? ` (${feeText(ran.gasSpent)})` : "";
  const kept = `· nothing moved but the network fee${gas}`;
  const v = ran?.verdict;
  if (!v) return { tone: "partial", title: "Reverted", items: "· reading why from the blocks around it…" };
  if (refusing && v.kind === "pool-marked") return { tone: "stop", title: `Refused: the pool is ${statusName(v.status).toLowerCase()}`, items: `· PoolNotOpen · GuardedSwap read the mark inside your transaction ${kept}` };
  if (v.kind === "pool-marked" || v.kind === "pool-changed") return { tone: "stop", title: "Cancelled: the pool just changed", items: `· ${cancelledLine(v)} ${kept}` };
  if (v.kind === "contract-error") return { tone: "stop", title: `Reverted: ${errorText({ name: v.name, args: v.args }).title}`, items: `· ${v.name} ${kept}` };
  return { tone: "stop", title: "Reverted", items: `· the reason is not confirmed: ${v.why} ${kept}` };
}

/** A network fee in ETH; one too small for eight decimals is said to be, not shown as 0. */
export const feeText = (wei: bigint) => (wei > 0n && fmtEth(wei) === "0" ? "less than 0.00000001 ETH" : `${fmtEth(wei)} ETH`);
