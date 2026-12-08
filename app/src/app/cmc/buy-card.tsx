"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { SignCard, type Amount, type Outcome } from "@/components/sign-card/sign-card";
import type { BuyChain } from "@/lib/cmc-buy/chains";
import { BUY_AMOUNTS_USD, type BuyAmountUsd } from "@/lib/cmc-buy/limits";
import { buyCardView, type BuyCardView } from "@/lib/cmc-buy/view";
import { cmcUsdcLogo } from "@/lib/cmc-logos";
import { LOGO_DATA } from "@/lib/hsk-logos/logo-data";
import { TokenMark } from "./token-mark";
import { useBuy } from "./use-buy";
import "./buy-card.css";

/*
  The /cmc buy card: pay USDC, receive the wrapper, on the wrapper's own
  chain, signed with the visitor's wallet on this page. The amount is one of
  BUY_AMOUNTS_USD; the route is LI.FI's for that amount and this wallet. The
  sign button follows the shared rule (SignCard canSign): a simulation of
  exactly these transactions passed and the check box is ok.
*/

export type BuyCardProps = {
  chain: BuyChain;
  tokenAddress: string;
  symbol: string;
  stock?: string;
  /** CMC's logo for the token (RowView.logo); without it the token's letters are drawn. */
  logo?: string;
  onClose: () => void;
  /** Told when signing starts and stops, so the row can keep its other controls still. */
  onBusyChange?: (busy: boolean) => void;
};

function AmountChips({ value, onPick, disabled }: { value: BuyAmountUsd; onPick: (v: BuyAmountUsd) => void; disabled: boolean }) {
  return (
    <div className="lab-intents cmc-amounts" role="group" aria-label="Amount to pay">
      {BUY_AMOUNTS_USD.map((v) => (
        <button key={v} type="button" className="lab-intent" aria-pressed={v === value} disabled={disabled} onClick={() => onPick(v)}>
          {v} USDC
        </button>
      ))}
    </div>
  );
}

/** The amounts with their token's and network's logos; a row without a token (no quote, amount unknown) keeps the empty mark. */
export function buyCardMarks(chain: BuyChain, symbol: string, logo: string | undefined, view: Pick<BuyCardView, "sends" | "receives">, outcome: Outcome | undefined) {
  const usdc = cmcUsdcLogo(chain.id, chain.usdc.address);
  const tokenMark = <TokenMark symbol={symbol} logo={logo} chainId={chain.id} />;
  const marked = (a: Amount | undefined, mark: ReactNode): Amount | undefined => (a && a.token ? { ...a, mark } : a);
  return {
    sends: marked(view.sends, <TokenMark symbol="USDC" logo={usdc ? LOGO_DATA[usdc] : null} chainId={chain.id} />),
    receives: marked(view.receives, tokenMark),
    outcome: outcome && { ...outcome, received: outcome.received.token ? { ...outcome.received, mark: tokenMark } : outcome.received },
  };
}

function Card({ chain, tokenAddress, symbol, stock, logo, amountUsd, onClose, onBusyChange }: Omit<BuyCardProps, "onClose"> & { amountUsd: BuyAmountUsd; onClose: () => void }) {
  const buy = useBuy({ chain, tokenAddress, symbol, stock, amountUsd });
  const view = buyCardView(buy.state);
  const marks = buyCardMarks(chain, symbol, logo, view, buy.outcome);
  const phase = buy.state.phase.kind;
  // Held until reload counts as busy for the row: no Cancel, no other amount, no DeSpell link beside it.
  const still = view.busy || view.held;
  useEffect(() => {
    onBusyChange?.(still);
  }, [still, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  const stuck = phase === "failed";
  return (
    <div className="lab-swap cmc-buy-card" data-chain={chain.id} data-phase={phase} data-simulation={view.simulation}>
      <SignCard
        title={view.title}
        scope={view.scope}
        meta={
          <span className={view.status.accent ? "ds-status is-accent" : "ds-status"}>
            <i />
            {view.status.text}
          </span>
        }
        sends={marks.sends}
        receives={marks.receives}
        route={view.route}
        cost={view.cost}
        check={view.check}
        signLabel={view.signLabel}
        sign={{ simulation: view.simulation, busy: view.busy, onSign: () => void buy.sign() }}
        prerequisite={buy.prerequisite}
        onCancel={stuck ? buy.newQuote : still ? undefined : onClose}
        outcome={marks.outcome}
        notice={
          buy.notice || buy.txLink ? (
            <span>
              {stuck ? "The transaction reverted. " : null}
              {buy.notice}
              {buy.txLink ? (
                <>
                  {" "}
                  <a href={buy.txLink} target="_blank" rel="noreferrer">
                    See it on the explorer
                  </a>
                </>
              ) : null}
            </span>
          ) : null
        }
      />
    </div>
  );
}

export function BuyCard(props: BuyCardProps) {
  const [amountUsd, setAmountUsd] = useState<BuyAmountUsd>(BUY_AMOUNTS_USD[0]);
  const [busy, setBusy] = useState(false);
  const { onBusyChange } = props;
  const busyChanged = useCallback(
    (b: boolean) => {
      setBusy(b);
      onBusyChange?.(b);
    },
    [onBusyChange],
  );
  return (
    <div className="cmc-buy-panel" data-buy-card>
      <AmountChips value={amountUsd} onPick={setAmountUsd} disabled={busy} />
      {/* A new amount is a new card: its own quote, plan and simulation. */}
      <Card key={amountUsd} {...props} amountUsd={amountUsd} onBusyChange={busyChanged} />
      <p className="cmc-buy-note" data-eligibility>
        Real funds on {props.chain.name}. Tokenized stocks are not offered to everyone: issuers often exclude US persons and some other
        countries. Check the issuer&apos;s terms before you buy.
      </p>
    </div>
  );
}
