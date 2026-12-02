"use client";

import { useState } from "react";
import { CircuitLine } from "@/components/circuit/circuit-line";
import { useLiveCheck } from "@/components/circuit/use-live-check";
import { AmountChips } from "@/components/swap/amount-chips";
import { SwapCard } from "@/components/swap/swap-card";
import { circuitGate, rejudgeOffered } from "@/lib/circuit/check";
import { SEEDED_POOL } from "@/lib/circuit/live-judgment";
import { circuitPageHref } from "@/lib/circuit/links";
import { X_LAYER_SWAP } from "@/lib/swap/chains";

/**
 * The X Layer mainnet swap card (USD₮0 → OKB through the seeded pool) behind the live judgment of that pool: held
 * until the pool is judged, held when the judgment says so, and judged again right before each transaction. While it
 * holds, the circuit line offers [Re-judge], so a failed re-judge before a transaction does not hold it for good.
 */
export function XLayerSwap() {
  const [amount, setAmount] = useState<bigint>(X_LAYER_SWAP.amounts[0]);
  const [busy, setBusy] = useState(false);
  const { check, rejudge, rejudgeFailed, recheck } = useLiveCheck(SEEDED_POOL, amount);
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <AmountChips chain={X_LAYER_SWAP} value={amount} onChange={setAmount} disabled={busy} />
      <SwapCard
        key={amount.toString()}
        chain={X_LAYER_SWAP}
        amountIn={amount}
        gate={circuitGate(check)}
        recheckGate={recheck}
        onBusyChange={setBusy}
        checkLine={
          <CircuitLine
            check={check}
            href={circuitPageHref(SEEDED_POOL.card.pool, amount)}
            rejudgeFailed={rejudgeFailed}
            onRejudge={rejudgeOffered(check, busy) ? rejudge : undefined}
          />
        }
      />
    </div>
  );
}
