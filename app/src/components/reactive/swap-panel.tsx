"use client";

import { useEffect, useRef, useState } from "react";
import type { Hex } from "viem";
import { SignCard, SignCardRow, type Outcome } from "@/components/sign-card/sign-card";
import { bestQuote, boardGate, type Board } from "@/lib/reactive/board";
import { revertedBox } from "@/lib/reactive/card";
import { txUrl } from "@/lib/reactive/platform";
import type { RunOutcome } from "@/lib/reactive/run";
import { buildSwapPlan, receivedOf } from "@/lib/reactive/swap-plan";
import { leftOutLines, parseUsdc, planStop, swapCard, swapLacks } from "@/lib/reactive/swap-view";
import { watchLine } from "@/lib/reactive/watch";
import { fmtEth, fmtUsdc } from "@/lib/swap/format";
import { ChangeTrace } from "./change-trace";
import { useLive } from "./live";
import { usePrepared } from "./use-prepared";
import { useRun } from "./use-run";
import styles from "./reactive.module.css";

/*
  The trader's card: USDC to ETH through the best open pool, signed through
  GuardedSwap. The quote follows the board every 2 seconds; a pool whose mark
  is up, or whose newest change is not reported yet, is left out and named.
  Right before each signature the board is read again, and inside the
  transaction GuardedSwap checks the same thing once more. The chat opens it
  at the amount the person named, with the amount inside the card
  (`amountInCard`); the button page keeps its own line above the card.
*/
export function SwapPanel({ onOutcome, amountInCard = false }: { onOutcome?: (o: RunOutcome) => void; amountInCard?: boolean } = {}) {
  const live = useLive();
  const { platform, board, amountIn, wallet, account, rightNetwork } = live;
  const run = useRun(platform, onOutcome);
  const [text, setText] = useState(fmtUsdc(amountIn));
  const [notice, setNotice] = useState<string | null>(null);
  const [outAtSign, setOutAtSign] = useState<{ id: Hex; originTx: Hex | null }[]>([]);
  const boardRef = useRef<Board | null>(board);
  useEffect(() => {
    boardRef.current = board;
  }, [board]);

  // The typed text decides: an amount that does not parse, or a board read for another amount, is not quoted.
  const typed = parseUsdc(text);
  const gate = boardGate(board, live.boardFailing, live.now || (board?.receivedAt ?? 0), run.busy, typed);
  const quote = gate.state === "ok" && board ? bestQuote(board) : null;
  const lacks = swapLacks(wallet, amountIn);
  const enabled = Boolean(account && rightNetwork && wallet && quote && !lacks && !run.frozen);
  const prep = usePrepared(
    platform,
    ["swap", account, quote?.pool.id, quote?.expectedOut.toString(), amountIn.toString(), wallet ? wallet.allowance >= amountIn : null],
    (nowSec) => buildSwapPlan(platform, quote!, wallet!, nowSec),
    enabled,
    10_000,
  );
  const phase = run.shownPhase(prep.preparedAt);
  const prepared = run.frozen ?? prep.prepared;
  const model = swapCard({
    platform,
    board,
    amountIn,
    typed,
    quote,
    wallet,
    phase,
    gate,
    connected: account !== null,
    lacks,
    prepared: prepared as never,
    prepError: prep.error,
    stale: !run.frozen && prep.stale,
  });
  const check = phase.kind === "reverted" ? revertedBox(run.ran) : model.check;

  function onSign() {
    const p = prep.prepared;
    if (!p || prep.stale || p.plan.facts.action !== "swap") return;
    const facts = p.plan.facts;
    if (planStop(facts, boardRef.current)) return;
    setNotice(null);
    setOutAtSign(leftOutLines(boardRef.current).map((l) => ({ id: l.pool.id, originTx: l.pool.mark.originTx })));
    void run.sign(p, {
      stopReason: () => planStop(facts, boardRef.current),
      freshCheck: async () => planStop(facts, await live.freshBoard()),
    });
  }

  let outcome: Outcome | undefined;
  if (phase.kind === "done") {
    const got = receivedOf(platform, phase.receipt);
    outcome = {
      received: { amount: got === null ? "see transaction" : `+${fmtEth(got)}`, token: got === null ? "" : "ETH", note: `block ${phase.receipt.blockNumber}` },
      tx: { hash: phase.hash, href: txUrl(phase.hash) },
      again: { label: "New quote", onClick: run.reset },
    };
  } else if (phase.kind === "reverted") {
    outcome = {
      received: { amount: "0", token: "ETH", note: "your USDC stayed in your wallet" },
      tx: { hash: phase.hash, href: txUrl(phase.hash) },
      again: { label: "New quote", onClick: run.reset },
    };
  }

  const prerequisite = phase.kind === "unconfirmed" ? { label: run.rechecking ? "Checking…" : "Check again", onClick: () => void run.recheck(), busy: run.rechecking } : (live.walletStep(setNotice) ?? undefined);
  const out = leftOutLines(board);
  const watch = watchLine(live.watch, live.watchFailing);
  const verdict = run.ran?.verdict;
  const cancelledPool = verdict && (verdict.kind === "pool-marked" || verdict.kind === "pool-changed") ? verdict.poolId : null;
  // The cancelled pool's newest change: the board's number, or the one the revert names when the board has not caught up.
  const cancelledChange = cancelledPool
    ? Math.max(verdict?.kind === "pool-changed" ? verdict.change : 0, board?.pools.find((p) => p.id.toLowerCase() === cancelledPool.toLowerCase())?.change ?? 0)
    : 0;

  const amountField = (
    <input
      inputMode="decimal"
      value={text}
      aria-invalid={parseUsdc(text) === null}
      disabled={run.busy || run.frozen !== null}
      onChange={(e) => {
        setText(e.target.value);
        const units = parseUsdc(e.target.value);
        if (units !== null) live.setAmountIn(units);
      }}
      aria-label="USDC to swap"
    />
  );

  return (
    <div className={styles.col} data-panel="swap" data-phase={phase.kind} data-simulation={model.simulation}>
      {amountInCard ? null : (
        <label className={styles.amount}>
          Swap
          {amountField}
          USDC for ETH
        </label>
      )}
      <SignCard
        title={model.title}
        scope={model.scope}
        meta={
          <span className={model.status.accent ? "ds-status is-accent" : "ds-status"}>
            <i />
            {model.status.text}
          </span>
        }
        sends={model.sends}
        receives={model.receives}
        route={model.route}
        cost={model.cost}
        extraRows={
          <>
            {amountInCard ? (
              <SignCardRow
                k="Amount"
                value={
                  <span className={styles.amount}>
                    {amountField}
                    USDC
                  </span>
                }
              />
            ) : null}
            {out.length > 0 ? (
              <SignCardRow
                k="Left out"
                value={
                  <span className={styles.leftOut}>
                    {out.map((l) => (
                      <span key={l.pool.id} className={styles.warnText}>
                        {l.name} · {l.line}
                      </span>
                    ))}
                  </span>
                }
              />
            ) : null}
            {watch.tone === "stop" ? <SignCardRow k="Watch" value={<span className={styles.stopText}>Stopped: a pool that changes now is refused</span>} /> : null}
          </>
        }
        check={check}
        signLabel={model.signLabel}
        sign={{ simulation: model.simulation, busy: run.busy, onSign }}
        prerequisite={prerequisite}
        onCancel={phase.kind === "reverted" || phase.kind === "done" || run.busy ? undefined : run.frozen ? run.reset : undefined}
        outcome={outcome}
        notice={notice ?? run.note ?? undefined}
      />
      {lacks?.link ? (
        <p className={styles.help}>
          {lacks.next}{" "}
          <a href={lacks.link.href} target="_blank" rel="noreferrer">
            {lacks.link.label} ↗
          </a>
        </p>
      ) : null}
      {phase.kind === "reverted" && cancelledPool ? (
        <section className={styles.panel} data-tone="stop" data-row="cancelled-trace">
          <ChangeTrace platform={platform} poolId={cancelledPool} originTx={null} title="The change that cancelled it" boardChange={cancelledChange || null} />
        </section>
      ) : null}
      {phase.kind === "done" && outAtSign.length > 0 ? (
        <section className={styles.panel} data-tone="ok" data-row="avoided-trace">
          {outAtSign.slice(0, 2).map((o) => (
            <ChangeTrace key={o.id} platform={platform} poolId={o.id} originTx={o.originTx} title="The change the route avoided" />
          ))}
        </section>
      ) : null}
    </div>
  );
}
