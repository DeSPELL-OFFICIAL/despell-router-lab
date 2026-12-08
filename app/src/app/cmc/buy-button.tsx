"use client";

import { useActionState, useEffect, useState } from "react";
import { buyChain } from "@/lib/cmc-buy/chains";
import { prepareBuyLink, type BuyLinkState } from "./actions";
import { BuyCard } from "./buy-card";

/*
  A row's buy controls. [Buy X] opens the buy card on this page: the
  visitor's own wallet pays USDC and receives the wrapper on its chain
  (buy-card.tsx). Under it, the older way stays as a second choice: a
  DeSpell link that opens the same trade in DeSpell, when DeSpell can buy
  the token (`disabledReason` is about that link only).
*/

type Props = {
  chainId: number;
  tokenAddress: string;
  symbol: string;
  primary: boolean;
  /** Why the DeSpell link is off, shown in its place; undefined when it can be used. */
  disabledReason?: string;
  /** The stock the list was measured for (its CMC symbol). The buy quote and the DeSpell link are refused if the list has moved on. */
  stock?: string;
  /** CMC's logo for the token (RowView.logo), drawn on the buy card's amounts. */
  logo?: string;
};

const timeUtc = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "unknown" : new Date(t).toISOString().slice(11, 16);
};

/** True once `expiresAt` has passed; re-renders at that moment. */
function useExpired(expiresAt: string | null): boolean {
  const [now, setNow] = useState(() => Date.now());
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  useEffect(() => {
    if (Number.isNaN(at)) return;
    const wait = at - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(wait + 250, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [at]);
  return !Number.isNaN(at) && now >= at;
}

/** The second choice: a DeSpell handoff link for the amount the list was ranked for. */
function DespellLink({ chainId, tokenAddress, disabledReason, stock }: Pick<Props, "chainId" | "tokenAddress" | "disabledReason" | "stock">) {
  const [state, action, pending] = useActionState<BuyLinkState, FormData>(prepareBuyLink, { status: "idle" });
  const expired = useExpired(state.status === "ready" ? state.expiresAt : null);

  if (disabledReason) {
    return (
      <p className="cmc-buy-note" data-handoff="off">
        DeSpell link: {disabledReason}
      </p>
    );
  }

  if (state.status === "ready" && !expired) {
    return (
      <div className="cmc-buy is-ready" data-handoff="ready">
        <p className="cmc-buy-line">
          Ready in DeSpell: pay {state.payAmount} {state.paySymbol}, receive {state.receiveSymbol}. Link valid until {timeUtc(state.expiresAt)} UTC.
        </p>
        <a className="ds-btn is-secondary" href={state.url} target="_blank" rel="noopener noreferrer" data-handoff-link>
          Open DeSpell to review and sign
        </a>
        <p className="cmc-buy-note">Opens {state.host}. Nothing moves until you sign there with your own wallet.</p>
      </div>
    );
  }

  return (
    <form action={action} className="cmc-buy-alt" data-handoff="idle">
      <input type="hidden" name="chainId" value={chainId} />
      <input type="hidden" name="tokenAddress" value={tokenAddress} />
      {stock && <input type="hidden" name="stock" value={stock} />}
      <button type="submit" className="ds-btn is-secondary" disabled={pending}>
        {pending ? "Preparing link…" : "Open in DeSpell"}
      </button>
      {expired && <p className="cmc-buy-note">The last link expired. Ask for a new one.</p>}
      {state.status === "error" && (
        <p className="cmc-buy-note is-error" role="alert">
          {state.message}
        </p>
      )}
    </form>
  );
}

export function BuyButton({ chainId, tokenAddress, symbol, primary, disabledReason, stock, logo }: Props) {
  const chain = buyChain(chainId);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!chain) {
    // No buy card on this chain: the DeSpell link stays the way to buy it, as before the card.
    return (
      <div className="cmc-buy">
        <button type="button" className="ds-btn is-secondary" disabled aria-describedby={`why-${chainId}-${tokenAddress}`}>
          Buy {symbol}
        </button>
        <p className="cmc-buy-note" id={`why-${chainId}-${tokenAddress}`}>
          Buying on this page is not wired for this chain yet.
        </p>
        <DespellLink chainId={chainId} tokenAddress={tokenAddress} disabledReason={disabledReason} stock={stock} />
      </div>
    );
  }

  return (
    <div className="cmc-buy" data-buy={open ? "open" : "closed"}>
      {open ? (
        <BuyCard chain={chain} tokenAddress={tokenAddress} symbol={symbol} stock={stock} logo={logo} onClose={() => setOpen(false)} onBusyChange={setBusy} />
      ) : (
        <button type="button" className={primary ? "ds-btn is-primary" : "ds-btn is-secondary"} onClick={() => setOpen(true)}>
          Buy {symbol}
        </button>
      )}
      {!busy && <DespellLink chainId={chainId} tokenAddress={tokenAddress} disabledReason={disabledReason} stock={stock} />}
    </div>
  );
}
