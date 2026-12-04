"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { Hex } from "viem";
import { SignCard, type Outcome } from "@/components/sign-card/sign-card";
import { holdsOwnPools, poolName, poolsOf, shownOwnPool, type JustOpened, type Pool, type Quote } from "@/lib/reactive/board";
import { revertedBox } from "@/lib/reactive/card";
import { logClient, readClient } from "@/lib/reactive/clients";
import { lateReasons, MARK_LATE_SECONDS, markWaitLine, ownerNow, readingProblem, STEP_TITLE, STEP_WHAT, STEPS, stepStates, unknownWhat, type Now, type OwnerFacts, type StepId } from "@/lib/reactive/owner";
import { openedPoolOf } from "@/lib/reactive/owner-plan";
import { actionFor, actionOfFacts, buildOwnerPlan, chainNow, finishedLine, ownerCard, ownerGate, ownerLacks, refusalHash, refusalRecord, refusalSeen, type OwnerAction } from "@/lib/reactive/owner-view";
import { txUrl } from "@/lib/reactive/platform";
import { passedOnce } from "@/lib/reactive/pool-trace";
import { readOwnPositions, readPositionRanges } from "@/lib/reactive/reads";
import { LOG_WINDOW } from "@/lib/reactive/rpc";
import type { RunOutcome } from "@/lib/reactive/run";
import { refusedByGuard } from "@/lib/reactive/simulate";
import { buildSwapPlan } from "@/lib/reactive/swap-plan";
import { swapCard } from "@/lib/reactive/swap-view";
import { fmtFee } from "@/lib/swap/format";
import { Chip } from "./bits";
import { ChangeTrace } from "./change-trace";
import { useLive } from "./live";
import { useOwnerRead, usePoolTrace } from "./use-live";
import { usePrepared } from "./use-prepared";
import { useRun } from "./use-run";
import { useStored } from "./use-stored";
import styles from "./reactive.module.css";

/*
  The pool owner's path, one thing to do at a time, with the visitor's own
  wallet: open a pool, add a little liquidity, pass the test, raise the fee,
  watch Reactive mark it, see a swap refused, set the fee back, pass the test
  again. Where they are is read from the chain, so a reload lands on the same
  step.
*/

const actionKey = (a: OwnerAction | null) => (a === null ? "none" : a.do === "fee" ? `fee-${a.fee}` : a.do === "withdraw" ? `withdraw-${a.tokenIds.join(".")}` : a.do);

/** `onOutcome` hears of every signed step that ends done or reverted, the swap sent to be refused included. */
export function OwnerPanel({ onOutcome }: { onOutcome?: (o: RunOutcome) => void } = {}) {
  const live = useLive();
  const { platform, board, params, wallet, account, rightNetwork, now } = live;
  const run = useRun(platform, onOutcome);
  const refuseRun = useRun(platform, onOutcome);
  const [notice, setNotice] = useState<string | null>(null);
  const [chosen, setChosen] = useStored(account ? `pool:${account.toLowerCase()}` : null);
  const [another, setAnother] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [opened, setOpened] = useState<JustOpened | null>(null);

  const mine = poolsOf(board, account);
  // Only one of the visitor's own pools, whatever this browser stored; none while the pool they just opened is not on
  // the board yet (the path waits on "Reading" instead of going back to an older pool of theirs).
  const own = shownOwnPool(mine, chosen, opened, account);
  const pool = another ? null : own.pool;
  // With more pools than the board reads at once, "no pool here" is only true once the visitor's own are on it: before
  // that the path does not offer to open (and pay the watch fee for) another.
  const ownPools = board !== null && holdsOwnPools(board, live.ownPositions);
  const owner = useOwnerRead(platform, pool ? { id: pool.id, key: pool.key } : null, params?.trialUsdc ?? null, true);
  const trace = usePoolTrace(platform, pool?.id ?? null, 5_000);
  const [seenAt, setSeenAt] = useStored(pool ? `refused:${pool.id.toLowerCase()}` : null);
  const positions = useQuery({
    queryKey: ["reactive-positions", pool?.id, account],
    queryFn: async () => readOwnPositions(readClient, account!, await readPositionRanges(logClient, pool!.id, pool!.openedAtBlock, LOG_WINDOW)),
    enabled: pool !== null && account !== null,
    refetchInterval: 15_000,
    retry: 1,
  });

  const clock = chainNow(board, now);
  const facts: OwnerFacts = {
    account,
    rightNetwork,
    ready: board !== null && params !== null && wallet !== null && ownPools && !own.waiting,
    pool,
    fillsTrial: pool ? (owner.data?.fillsTrial ?? null) : null,
    feeCap: params?.maxFee ?? 0,
    now: clock,
    preview: owner.data?.preview ?? null,
    passedOnce: pool ? passedOnce(trace.data ?? null, pool.openedAtBlock) : null,
    refusalSeen: refusalSeen(pool, params?.maxFee ?? 0, seenAt),
  };
  const at = ownerNow(facts);
  const states = stepStates(facts);
  // The finished card says the swap was refused only once the chain says so: its receipt, read again here.
  const refusal = refusalHash(pool, params?.maxFee ?? 0, seenAt);
  const refusalReceipt = useQuery({
    queryKey: ["reactive-refusal", refusal],
    queryFn: async () => (await readClient.getTransactionReceipt({ hash: refusal! })).status,
    enabled: refusal !== null && at.kind === "finished",
    staleTime: Infinity,
    refetchInterval: (q) => (q.state.data ? false : 10_000),
    retry: 1,
  });
  const held = positions.data ?? [];
  const positionIds = held.map((p) => p.id);
  const action: OwnerAction | null = withdrawing && positionIds.length > 0 ? { do: "withdraw", tokenIds: positionIds } : actionFor(at);
  const gate = ownerGate(board, live.boardFailing, now || (board?.receivedAt ?? 0), run.busy);
  const lacks = action ? ownerLacks(action, wallet, params) : null;
  const prep = usePrepared(
    platform,
    ["owner", account, actionKey(action), pool?.id ?? "new", pool?.change, pool?.lpFee, params?.watchFee.toString()],
    (nowSec) => buildOwnerPlan(platform, account!, action!, pool, { board: board!, params: params!, positions: held }, nowSec),
    Boolean(account && rightNetwork && action && board && params && wallet && gate.state === "ok" && !lacks && !run.frozen),
  );
  const phase = run.shownPhase(prep.preparedAt);
  const prepared = run.frozen ?? prep.prepared;

  function onSign() {
    const p = prep.prepared;
    if (!p || prep.stale) return;
    setNotice(null);
    void run.sign(p, {
      after: (ph) => {
        if (ph.kind !== "done" || !account) return;
        if (p.plan.facts.action === "open") {
          const id = openedPoolOf(platform, ph.receipt, account);
          if (id) setChosen(id);
          setOpened({ account, id, had: mine.length });
          setAnother(false);
        }
        if (p.plan.facts.action === "withdraw") setWithdrawing(false);
      },
    });
  }

  const walletStep = live.walletStep(setNotice);
  // A signed plan's card stays until [Next step], even when the path has already moved on to a step with nothing to sign.
  const signed = run.frozen ? actionOfFacts(run.frozen.plan.facts) : null;
  const shown = signed ?? action;
  const showCard = shown !== null;
  const model = shown
    ? ownerCard({ platform, board, params, action: shown, pool, phase, gate, connected: account !== null, lacks: signed ? null : lacks, prepared: prepared as never, prepError: signed ? null : prep.error, stale: !run.frozen && prep.stale })
    : null;
  let outcome: Outcome | undefined;
  if (phase.kind === "done" || phase.kind === "reverted") {
    outcome = {
      received: phase.kind === "done" ? { amount: "Done", token: "", note: `block ${phase.receipt.blockNumber}` } : { amount: "Nothing changed", token: "", note: "the transaction reverted" },
      tx: { hash: phase.hash, href: txUrl(phase.hash) },
      again: { label: "Next step", onClick: run.reset },
    };
  }

  return (
    <div className={styles.col} data-panel="owner" data-step={at.kind === "step" ? at.step : at.kind} data-phase={phase.kind}>
      {mine.length > 1 && !another ? (
        <label className={styles.amount}>
          Your pool
          <select className={styles.select} value={pool?.id ?? ""} onChange={(e) => setChosen(e.target.value)} disabled={run.busy}>
            {mine.map((p) => (
              <option key={p.id} value={p.id}>
                {poolName(p.index)} · fee {fmtFee(p.lpFee)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <Steps states={states} at={at} pool={pool} boardTime={clock} />
      <NowPanel at={at} pool={pool} clock={clock} stuck={readingProblem({ board: board !== null, boardFailing: live.boardFailing, ownPools, ownFailing: live.ownFailing, pool: pool !== null, poolRead: owner.data !== undefined, poolError: owner.error })} />
      {at.kind === "step" && at.step === "mark" && pool ? (
        <section className={styles.panel} data-tone="wait" data-row="mark-wait">
          <h3>Waiting for the mark</h3>
          <p>{markWaitLine(clock && pool.changedAt ? clock - pool.changedAt : null)}</p>
          {clock - pool.changedAt > MARK_LATE_SECONDS ? (
            <ul className={styles.help}>
              {(lateReasons(live.watch).length ? lateReasons(live.watch) : ["Nothing read is wrong: the Reactive network has not answered yet."]).map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : null}
          <ChangeTrace platform={platform} poolId={pool.id} originTx={null} boardChange={pool.change} />
        </section>
      ) : null}
      {at.kind === "step" && at.step === "refuse" && pool ? <Refuse
          pool={pool}
          run={refuseRun}
          onSeen={(hash) => {
            setSeenAt(refusalRecord(pool.change, hash));
            refuseRun.reset();
          }}
        /> : null}
      {showCard && model ? (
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
          check={phase.kind === "reverted" ? revertedBox(run.ran) : model.check}
          signLabel={model.signLabel}
          sign={{ simulation: model.simulation, busy: run.busy, onSign }}
          prerequisite={phase.kind === "unconfirmed" ? { label: run.rechecking ? "Checking…" : "Check again", onClick: () => void run.recheck(), busy: run.rechecking } : (walletStep ?? undefined)}
          onCancel={withdrawing && !run.busy && !run.frozen ? () => setWithdrawing(false) : run.frozen && !run.busy && phase.kind === "idle" ? run.reset : undefined}
          outcome={outcome}
          notice={notice ?? run.note ?? undefined}
        />
      ) : walletStep && (at.kind === "connect" || at.kind === "switch") ? (
        <div className={styles.actions}>
          <button type="button" className="ds-btn is-lg is-primary" onClick={walletStep.onClick} disabled={walletStep.busy}>
            {walletStep.label}
          </button>
          {notice ? <p className={styles.help}>{notice}</p> : null}
        </div>
      ) : null}
      {lacks?.link ? (
        <p className={styles.help}>
          {lacks.next}{" "}
          <a href={lacks.link.href} target="_blank" rel="noreferrer">
            {lacks.link.label} ↗
          </a>
        </p>
      ) : null}
      {at.kind === "finished" && pool ? (
        <section className={styles.panel} data-tone="ok" data-row="finished">
          <h3>{poolName(pool.index)} went all the way round</h3>
          <p>{finishedLine(facts.refusalSeen, refusal, refusalReceipt.data ?? null)}</p>
          {refusal ? (
            <p className={styles.dim}>
              The swap:{" "}
              <a href={txUrl(refusal)} target="_blank" rel="noreferrer">
                {refusal.slice(0, 10)}…{refusal.slice(-4)} ↗
              </a>
            </p>
          ) : null}
          <ChangeTrace platform={platform} poolId={pool.id} originTx={null} title="Its newest change" boardChange={pool.change} />
        </section>
      ) : null}
      <div className={styles.actions}>
        {pool && positionIds.length > 0 && !withdrawing && !run.busy ? (
          <button type="button" className="ds-btn is-secondary" onClick={() => { run.reset(); setWithdrawing(true); }}>
            Take liquidity out
          </button>
        ) : null}
        {at.kind === "finished" && !another && !run.busy ? (
          <button type="button" className="ds-btn is-secondary" onClick={() => { run.reset(); setAnother(true); }}>
            Open another pool
          </button>
        ) : null}
        {another && mine.length > 0 && !run.busy ? (
          <button type="button" className="ds-btn is-secondary" onClick={() => { run.reset(); setAnother(false); }}>
            Back to your pool
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Steps({ states, at, pool, boardTime }: { states: ReturnType<typeof stepStates>; at: Now; pool: Pool | null; boardTime: number }) {
  return (
    <section className={styles.panel}>
      <div className={styles.panelHead}>
        <h3>{pool ? `Your pool · ${poolName(pool.index)}` : "Your pool"}</h3>
        {pool ? <Chip pool={pool} at={boardTime} /> : null}
      </div>
      <ol className={styles.steps} aria-label="Your pool's path">
        {STEPS.map((id: StepId) => (
          <li key={id} className={styles.step} data-state={states[id]} data-step={id} aria-current={at.kind === "step" && at.step === id ? "step" : undefined}>
            <b>{STEP_TITLE[id]}</b>
            {states[id] === "now" ? <span className={styles.stepWhat}>{STEP_WHAT[id]}</span> : null}
            {states[id] === "unknown" ? <span className={styles.stepWhat}>{unknownWhat(id)}</span> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function NowPanel({ at, pool, clock, stuck }: { at: Now; pool: Pool | null; clock: number; stuck: { title: string; next: string } | null }) {
  if (at.kind === "connect") return <p className={styles.help}>Connect a wallet: every step is signed by you, on Base Sepolia.</p>;
  if (at.kind === "switch") return <p className={styles.help}>Switch your wallet to Base Sepolia.</p>;
  if (at.kind === "reading" && stuck) {
    return (
      <section className={styles.panel} data-tone="stop" data-row="read-failed">
        <h3>{stuck.title}</h3>
        <p>Next: {stuck.next}</p>
      </section>
    );
  }
  if (at.kind === "reading") return <p className={styles.help}>Reading your pool from the chain…</p>;
  if (at.kind !== "step" || !at.wait) return null;
  return (
    <section className={styles.panel} data-tone="wait" data-row="wait">
      <h3>Now: {STEP_TITLE[at.step]}</h3>
      <p>Not yet: {at.wait}.</p>
      {pool && at.step !== "mark" && clock ? <p className={styles.dim}>Last change {Math.max(0, clock - pool.changedAt)} s ago, on the chain&apos;s clock.</p> : null}
    </section>
  );
}

/*
  The refused swap. The page first simulates the trial swap through
  GuardedSwap: the contract's own error says it would be refused, and nothing
  is sent. The visitor may then send it anyway to see the chain refuse it
  (network fee only), or go on.
*/
function Refuse({ pool, run, onSeen }: { pool: Pool; run: ReturnType<typeof useRun>; onSeen: (sent: Hex | null) => void }) {
  const live = useLive();
  const { platform, board, params, wallet, account, rightNetwork } = live;
  const owner = useOwnerRead(platform, { id: pool.id, key: pool.key }, params?.trialUsdc ?? null, false);
  const trialOut = owner.data?.trialOut ?? 0n;
  const quote: Quote | null = params && trialOut > 0n && owner.data ? { pool, amountIn: params.trialUsdc, expectedOut: trialOut, block: owner.data.block } : null;
  const prep = usePrepared(
    platform,
    ["refuse", account, pool.id, pool.change, quote?.expectedOut.toString(), wallet ? wallet.allowance >= (params?.trialUsdc ?? 0n) : null],
    (nowSec) => buildSwapPlan(platform, quote!, wallet!, nowSec),
    Boolean(account && rightNetwork && wallet && quote && !run.frozen),
  );
  const phase = run.shownPhase(prep.preparedAt);
  const prepared = run.frozen ?? prep.prepared;
  const model = swapCard({ platform, board, amountIn: params?.trialUsdc ?? 0n, quote, wallet, phase, gate: { state: "ok" }, connected: account !== null, lacks: null, prepared: prepared as never, prepError: prep.error, stale: !run.frozen && prep.stale });
  const refused = refusedByGuard(prepared?.sim ?? null);
  const check = phase.kind === "reverted" ? revertedBox(run.ran, true) : model.check;
  return (
    <div className={styles.col} data-row="refuse" data-refused={refused}>
      <SignCard
        title={`Swap through ${poolName(pool.index)}`}
        scope={model.scope}
        meta={
          <span className="ds-status">
            <i />
            {phase.kind === "reverted" ? "Refused on chain" : refused ? "Refused in simulation" : model.status.text}
          </span>
        }
        sends={model.sends}
        receives={model.receives}
        route={{ label: `${poolName(pool.index)} only · through GuardedSwap`, note: "a trader's swap" }}
        cost={model.cost}
        check={check}
        signLabel="Swap"
        sign={{ simulation: model.simulation, busy: run.busy, onSign: () => undefined }}
        prerequisite={phase.kind === "unconfirmed" ? { label: run.rechecking ? "Checking…" : "Check again", onClick: () => void run.recheck(), busy: run.rechecking } : (live.walletStep(() => undefined) ?? undefined)}
        outcome={
          phase.kind === "reverted" || phase.kind === "done"
            ? { received: { amount: phase.kind === "reverted" ? "0" : "see transaction", token: phase.kind === "reverted" ? "ETH" : "", note: phase.kind === "reverted" ? "your USDC stayed in your wallet" : undefined }, tx: { hash: phase.hash, href: txUrl(phase.hash) } }
            : undefined
        }
        notice={run.note ?? undefined}
      />
      {phase.kind === "idle" && refused && prepared && !prep.stale ? (
        <div className={styles.actions}>
          {/* The path moves on only from [Next: set the fee back], so the chain's refusal stays on screen until then. */}
          {/* Buttons do not wrap: labels stay short enough for a phone. */}
          <button type="button" className="ds-btn is-secondary" onClick={() => void run.sendAnyway(prepared, prep.stale)}>
            Send it anyway (network fee only)
          </button>
          <button type="button" className="ds-btn" onClick={() => onSeen(null)}>
            Skip: the simulation is enough
          </button>
        </div>
      ) : null}
      {phase.kind === "reverted" || phase.kind === "done" ? (
        <div className={styles.actions}>
          <button type="button" className="ds-btn is-primary" onClick={() => onSeen(phase.hash)}>
            Next: set the fee back
          </button>
        </div>
      ) : null}
    </div>
  );
}
