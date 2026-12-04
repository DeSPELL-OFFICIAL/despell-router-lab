import type { SignCardProps } from "@/components/sign-card/sign-card";
import { fmtEth, fmtFee, fmtUsdc } from "@/lib/swap/format";
import { isOpenPool, leftOutPools, poolName, poolState, type Board, type Pool, type Quote } from "./board";
import { checkFor, commonDetail, costOf, simulationState, statusPill, toYou, type Prepared, type Shared } from "./card";
import type { SwapFacts } from "./plan";
import { CHAIN_NAME, type Platform } from "./platform";
import { notEnoughEth, notEnoughUsdc, type Problem } from "./problems";
import { decodeSwapPlan, minOutFor, SLIPPAGE_BPS, type Wallet } from "./swap-plan";

/* The swap card, from the board, the wallet and the prepared plan. Pure. */

export type SwapState = Omit<Shared, "prepared"> & {
  platform: Platform;
  board: Board | null;
  amountIn: bigint;
  quote: Quote | null;
  wallet: Wallet | null;
  prepared: Prepared<SwapFacts> | null;
  /** The amount typed now: null when the text is not an amount, so the card does not show the last valid one. */
  typed?: bigint | null;
};

export type SwapCardModel = Pick<SignCardProps, "title" | "scope" | "sends" | "receives" | "route" | "cost" | "check" | "signLabel"> & {
  status: { text: string; accent: boolean };
  simulation: NonNullable<SignCardProps["sign"]>["simulation"];
};

export function swapLacks(wallet: Wallet | null, amountIn: bigint): Problem | null {
  if (!wallet) return null;
  if (wallet.usdc < amountIn) return notEnoughUsdc(fmtUsdc(wallet.usdc), fmtUsdc(amountIn));
  if (wallet.eth === 0n) return notEnoughEth("0", "0.00001");
  return null;
}

/** "10", "10.5"; null when it is not a positive USDC amount with at most six decimals. */
export function parseUsdc(text: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{0,6}))?$/u.exec(text.trim());
  if (!m) return null;
  const units = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  return units > 0n ? units : null;
}

export function swapCard(s: SwapState): SwapCardModel {
  const { plan } = s.prepared ?? {};
  const shown = plan?.facts ?? null;
  const amountIn = shown?.amountIn ?? s.amountIn;
  const out = shown ? { expected: shown.expectedOut, min: shown.minOut, fee: shown.lpFee } : s.quote ? { expected: s.quote.expectedOut, min: minOutFor(s.quote.expectedOut), fee: s.quote.pool.lpFee } : null;
  const poolId = shown?.poolId ?? s.quote?.pool.id;
  const pool = poolId && s.board?.pools.find((p) => p.id.toLowerCase() === poolId.toLowerCase());
  const done = s.phase.kind === "done";
  const check = done
    ? ({ tone: "ok", title: "Swapped through GuardedSwap", items: "· the pool was open inside your transaction" } as const)
    : checkFor(s, () => {
        const d = decodeSwapPlan(s.platform, s.prepared!.plan, s.board!);
        return {
          ok: { title: "Checked", items: `· GuardedSwap · ${d.swap.poolName} open · min ${fmtEth(d.swap.minOut)} ETH · ${toYou(d.swap.recipient)}` },
          detail: [
            ["Contract", `GuardedSwap ${d.swap.to}`],
            ["Pool", `${d.swap.poolName} ${d.swap.poolId}`],
            ["Pool's hook", `${s.platform.hook} (watched)`],
            ["You send", `${fmtUsdc(d.swap.amountIn)} USDC`],
            ["You get at least", `${fmtEth(d.swap.minOut)} ETH`],
            ["Recipient", d.swap.recipient],
            ["Approval", d.approve ? `${fmtUsdc(d.approve.amount)} USDC to ${d.approve.spender}` : "already in place"],
            ...commonDetail(s.prepared!, true),
          ],
        };
      });
  const signatures = plan?.steps.length ?? 1;
  return {
    title: done ? "Swapped" : "Swap",
    scope: `· ${CHAIN_NAME}`,
    status: statusPill(s.phase, s.quote ? "Live quote" : "No quote"),
    sends: !shown && s.typed === null ? { amount: "—", token: "USDC", note: "enter an amount" } : { amount: `-${fmtUsdc(amountIn)}`, token: "USDC" },
    receives: out ? { amount: `≈ ${fmtEth(out.expected)}`, token: "ETH", note: `min ${fmtEth(out.min)}` } : undefined,
    route: pool ? { label: `${poolName(pool.index)} · Uniswap v4`, note: `fee ${fmtFee(out?.fee ?? pool.lpFee)}` } : { label: undefined },
    cost: costOf(s.prepared, out ? [{ label: "Pool fee, inside the price", value: fmtFee(out.fee) }, { label: "Slippage limit", value: `${SLIPPAGE_BPS / 100}%` }] : []),
    check,
    signLabel: signatures > 1 ? "Approve and swap" : "Swap",
    simulation: simulationState(s),
  };
}

/** "Pool A · Narrowed · 3 s ago" for every pool the route leaves out because of its mark. */
export function leftOutLines(board: Board | null): { pool: Pool; name: string; line: string }[] {
  if (!board) return [];
  return leftOutPools(board).map((pool) => {
    const { label, detail } = poolState(pool, board.timestamp);
    return { pool, name: poolName(pool.index), line: detail ? `${label} · ${detail}` : label };
  });
}

/** Why this plan must not be signed on this board, or null. */
export function planStop(plan: { poolId: `0x${string}` }, board: Board | null): string | null {
  if (!board) return "the pools are not read";
  const pool = board.pools.find((p) => p.id.toLowerCase() === plan.poolId.toLowerCase());
  if (!pool) return "the pool is not on the list any more";
  if (isOpenPool(pool)) return null;
  const { label, detail } = poolState(pool, board.timestamp);
  return `${poolName(pool.index)} just changed (${label}${detail ? `, ${detail}` : ""})`;
}

