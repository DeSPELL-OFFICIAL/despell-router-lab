"use client";

import type { XLayerSwap } from "@/lib/swap/chains";
import { fmtUsdc } from "@/lib/swap/format";

/*
  The amounts a mainnet card offers (chain.amounts: 1, 5, 20 USD₮0 on X
  Layer), one pressed. The page holds the choice and passes it to SwapCard
  as amountIn; the plan builder and the decoder refuse anything above
  chain.maxAmountIn whatever the page passes. Disable it while the card
  signs (SwapCard onBusyChange) so the amount cannot change under a
  signature.
*/
export function AmountChips({ chain, value, onChange, disabled = false }: { chain: XLayerSwap; value: bigint; onChange: (amount: bigint) => void; disabled?: boolean }) {
  return (
    <div className="lab-intents" role="group" aria-label={`${chain.tokenIn.symbol} to swap`}>
      {chain.amounts.map((amount) => (
        <button
          key={amount.toString()}
          type="button"
          className="lab-intent"
          data-amount={amount.toString()}
          aria-pressed={amount === value}
          disabled={disabled}
          style={disabled ? { opacity: 0.55, cursor: "not-allowed" } : undefined}
          onClick={() => onChange(amount)}
        >
          {fmtUsdc(amount)} {chain.tokenIn.symbol}
        </button>
      ))}
    </div>
  );
}
