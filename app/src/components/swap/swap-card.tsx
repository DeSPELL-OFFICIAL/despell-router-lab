"use client";

import { useEffect, type ReactNode } from "react";
import type { Hex } from "viem";
import { SignCard } from "@/components/sign-card/sign-card";
import type { SwapChain } from "@/lib/swap/chains";
import { cardView, type ContestGate } from "@/lib/swap/view";
import { TestUsdcHelp } from "./test-usdc-help";
import { useSwap } from "./use-swap";

export type SwapCardProps = {
  chain: SwapChain;
  /** Base units of the chain's token in (6 decimals: USDC, USD₮0). */
  amountIn: bigint;
  /** A contest's own rows, after the cost row (e.g. "Pools left out", "Circuit #7"). */
  extraRows?: ReactNode;
  /**
   * The contest's own check, required so a page cannot forget it: "pending" while it runs, "hold" to
   * stop, "ok" to allow. Only "ok" lets the sign button turn on. Pages with no check pass NO_CONTEST_CHECK.
   */
  gate: ContestGate;
  /**
   * Base Sepolia: pools the contest's check leaves out of the route. The quote skips them, and a plan through one of
   * them is not signed. `null` while the check has not answered yet (no quote is read). Default: none.
   */
  leaveOut?: readonly Hex[] | null;
  /**
   * Base Sepolia: reads the pools to leave out again, awaited right before each transaction is simulated and sent.
   * A plan through a pool it returns is not sent; a failed read stops signing.
   */
  recheckLeaveOut?: () => Promise<readonly Hex[]>;
  /**
   * The contest's check, run again right before each transaction (approval and swap) is simulated and sent. Anything
   * but "ok", or a failed read, stops signing before the wallet is asked. `gate` must stay "ok" meanwhile too.
   * The function passed at that moment is the one asked, so it may change between renders; taking it away while the
   * card signs stops signing.
   */
  recheckGate?: () => Promise<ContestGate>;
  /** Cancel closes the card. Leave it out while another card is signing. */
  onCancel?: () => void;
  /** Told when this card starts and stops signing, so the page can keep other controls still. */
  onBusyChange?: (busy: boolean) => void;
  /** A contest's one line inside the check box (e.g. the pool judgment circuit). */
  checkLine?: ReactNode;
};

/** A live signing card: USDC -> ETH on a test network, or USD₮0 -> OKB on X Layer mainnet. */
export function SwapCard({ chain, amountIn, extraRows, gate, leaveOut = [], recheckLeaveOut, recheckGate, onCancel, onBusyChange, checkLine }: SwapCardProps) {
  const swap = useSwap(chain, amountIn, gate, leaveOut, recheckLeaveOut, recheckGate);
  const phaseKind = swap.state.phase.kind;
  useEffect(() => {
    onBusyChange?.(phaseKind === "signing" || phaseKind === "unconfirmed");
  }, [phaseKind, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  const view = cardView(swap.state);
  const phase = swap.state.phase.kind;
  const stuck = phase === "failed";
  return (
    <div className="lab-swap" data-chain={chain.id} data-phase={phase} data-simulation={view.simulation}>
      <SignCard
        title={view.title}
        scope={view.scope}
        meta={
          <span className={view.status.accent ? "ds-status is-accent" : "ds-status"}>
            <i />
            {view.status.text}
          </span>
        }
        sends={view.sends}
        receives={view.receives}
        route={view.route}
        cost={view.cost}
        extraRows={extraRows}
        check={checkLine ? { ...view.check, line: checkLine } : view.check}
        signLabel={view.signLabel}
        sign={{ simulation: view.simulation, busy: view.busy, onSign: () => void swap.sign() }}
        prerequisite={swap.prerequisite}
        onCancel={stuck ? swap.reset : view.busy ? undefined : onCancel}
        outcome={swap.outcome}
        notice={
          swap.notice || swap.txLink ? (
            <span>
              {stuck ? "The transaction reverted. " : null}
              {swap.notice}
              {swap.txLink ? (
                <>
                  {" "}
                  <a href={swap.txLink} target="_blank" rel="noreferrer">
                    See it on the explorer
                  </a>
                </>
              ) : null}
            </span>
          ) : null
        }
      />
      <TestUsdcHelp chain={chain} amountIn={amountIn} usdc={swap.state.balances?.usdc ?? null} />
    </div>
  );
}
