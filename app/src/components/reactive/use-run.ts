"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { isAddressEqual, TransactionReceiptNotFoundError, type Hex, type TransactionReceipt } from "viem";
import { useConnection, useSendTransaction } from "wagmi";
import { gasLimits, type Prepared } from "@/lib/reactive/card";
import { pastClient, readClient, logClient } from "@/lib/reactive/clients";
import { BASE_SEPOLIA_ID, type Platform } from "@/lib/reactive/platform";
import type { Tx } from "@/lib/swap/plan";
import { problemOf } from "@/lib/reactive/problems";
import { readRevert } from "@/lib/reactive/revert-read";
import type { RevertVerdict } from "@/lib/reactive/revert";
import { afterCheck, afterError, afterRun, asSigningPlan, canSendRefused, isBusy, outcomeOf, phaseNow, type RunOutcome, type RunPhase, type RunUpdate } from "@/lib/reactive/run";
import { simulatePlan } from "@/lib/reactive/simulate";
import { firstLine } from "@/lib/swap/outcome";
import { recheckUnconfirmed, runSigning, type Replacement, type WaitResult } from "@/lib/swap/sign-loop";

/*
  Signs one prepared plan with the lab's signing loop: simulate again before
  each transaction, stop on a failed check, keep "sent but not confirmed"
  apart. While it runs, the plan it signs stays on screen (frozen). A
  reverted transaction is replayed on the blocks around it to learn why;
  only that answer may say the pool just changed.

  `onOutcome`, when given, hears once of every run that ends done or reverted,
  however it ended: signed, sent anyway, or confirmed by [Check again].
*/

/** Told the phase a run ends on: an opened pool to select, a refusal seen. */
export type After = (phase: RunPhase) => void;

export type Ran = { prepared: Prepared; receipt: TransactionReceipt | null; verdict: RevertVerdict | null; gasSpent: bigint | null; at: number };

const nowMs = () => Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(hash: Hex, timeout?: number): Promise<WaitResult> {
  const seen: { replacement: Replacement | null } = { replacement: null };
  const receipt = await readClient.waitForTransactionReceipt({
    hash,
    timeout,
    onReplaced: (r) => {
      seen.replacement = { reason: r.reason, to: r.transaction.to, data: r.transaction.input, value: r.transaction.value };
    },
  });
  return { receipt, replacement: seen.replacement };
}

/** What the transaction cost: L2 gas and, on an OP chain, the L1 data fee. */
const spent = (r: TransactionReceipt) => r.gasUsed * r.effectiveGasPrice + ((r as { l1Fee?: bigint | null }).l1Fee ?? 0n);

export function useRun(platform: Platform, onOutcome?: (o: RunOutcome) => void) {
  const connection = useConnection();
  const send = useSendTransaction();
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<RunPhase>({ kind: "idle" });
  const [frozen, setFrozen] = useState<Prepared | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [ran, setRan] = useState<Ran | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = () => void queryClient.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && (q.queryKey[0] as string).startsWith("reactive-") });

  async function settleRun(prepared: Prepared, update: RunUpdate, after?: After) {
    if (!alive.current) return;
    if (update.phase) after?.(update.phase);
    if (update.frozen === "release") setFrozen(null);
    if (update.phase) setPhase(update.phase);
    setNote(update.note);
    const outcome = outcomeOf(update.phase);
    if (outcome) onOutcome?.(outcome);
    const p = update.phase;
    if (p?.kind === "done") setRan({ prepared, receipt: p.receipt, verdict: null, gasSpent: spent(p.receipt), at: nowMs() });
    if (p?.kind === "reverted") {
      const [verdict, receipt] = await Promise.all([
        readRevert({ past: pastClient, logs: logClient }, platform, prepared.plan, p.step, p.hash),
        readClient.getTransactionReceipt({ hash: p.hash }).catch(() => null),
      ]);
      if (alive.current) setRan({ prepared, receipt, verdict, gasSpent: receipt ? spent(receipt) : null, at: nowMs() });
    }
  }

  const sendTx = (prepared: Prepared, tx: Tx, gas: bigint | undefined) =>
    send.mutateAsync({ account: prepared.plan.account, chainId: BASE_SEPOLIA_ID, to: tx.to, data: tx.data, value: tx.value, gas });

  async function sign(prepared: Prepared, checks: { stopReason?: () => string | null; freshCheck?: () => Promise<string | null>; after?: After } = {}) {
    const { plan, sim } = prepared;
    const account = connection.address;
    if (inFlight.current || !sim.ok || sim.planId !== plan.id || !account || !isAddressEqual(account, plan.account) || connection.chainId !== BASE_SEPOLIA_ID) return;
    inFlight.current = true;
    setNote(null);
    setRan(null);
    setFrozen(prepared);
    const gas = gasLimits(prepared);
    try {
      const result = await runSigning(asSigningPlan(plan), {
        simulate: async (from, minBlock) => {
          const s = await simulatePlan(readClient, platform, plan, from, minBlock);
          return s.ok ? { ok: true } : { ok: false, reason: s.reason };
        },
        send: (tx) => sendTx(prepared, tx, gas[plan.steps.findIndex((s) => s.tx === tx)]),
        wait: (hash) => waitFor(hash),
        nonceOf: (hash) => readClient.getTransaction({ hash }).then((t) => t.nonce),
        stopReason: () => (!alive.current ? "the card was closed" : (checks.stopReason?.() ?? null)),
        freshCheck: checks.freshCheck,
        onPhase: (ph) => {
          if (!alive.current) return;
          if (ph.kind === "signing") setPhase(ph);
        },
        nowMs,
        sleep,
      });
      await settleRun(prepared, afterRun(plan, result, nowMs()), checks.after);
    } catch (error) {
      // runSigning returns its outcomes; this is a bug path. Stay locked: what was sent is unknown.
      if (alive.current) setNote(`Signing stopped on an unexpected error: ${firstLine(error)}. Check your wallet's activity, then reload the page.`);
    } finally {
      inFlight.current = false;
      refresh();
    }
  }

  /**
   * Sends the plan's last transaction without the simulation passing: to see the contract itself refuse it. Gas only.
   * Only for a plan whose simulation GuardedSwap refused, and never for a plan shown before the latest inputs (`stale`).
   */
  async function sendAnyway(prepared: Prepared, stale: boolean, after?: After) {
    const { plan } = prepared;
    const account = connection.address;
    if (inFlight.current || !canSendRefused(prepared, stale) || !account || !isAddressEqual(account, plan.account) || connection.chainId !== BASE_SEPOLIA_ID) return;
    inFlight.current = true;
    setNote(null);
    setRan(null);
    setFrozen(prepared);
    const step = plan.steps.length - 1;
    const total = plan.steps.length;
    try {
      setPhase({ kind: "signing", step, total, waiting: "wallet" });
      let hash: Hex;
      try {
        hash = await sendTx(prepared, plan.steps[step].tx, 300_000n);
      } catch (error) {
        await settleRun(prepared, afterError(problemOf(error, "signing"), nowMs()));
        return;
      }
      setPhase({ kind: "signing", step, total, waiting: "chain" });
      try {
        const { receipt } = await waitFor(hash);
        await settleRun(prepared, receipt.status === "success" ? { phase: { kind: "done", hash, receipt }, frozen: "keep", note: null } : { phase: { kind: "reverted", step, total, hash }, frozen: "keep", note: null }, after);
      } catch (error) {
        await settleRun(prepared, { phase: { kind: "unconfirmed", step, total, hash, nonce: null }, frozen: "keep", note: `Sent, but its receipt could not be read (${firstLine(error)}). Check again before signing anything else.` });
      }
    } finally {
      inFlight.current = false;
      refresh();
    }
  }

  async function recheck() {
    if (!frozen || phase.kind !== "unconfirmed" || rechecking) return;
    const { plan } = frozen;
    const { step, hash, nonce } = phase;
    setRechecking(true);
    try {
      const r = await recheckUnconfirmed(asSigningPlan(plan), step, hash, nonce, {
        wait: (h) => waitFor(h, 15_000),
        nonceOf: (h) => readClient.getTransaction({ hash: h }).then((t) => t.nonce),
        latestNonce: () => readClient.getTransactionCount({ address: plan.account, blockTag: "latest" }),
        receipt: (h) =>
          readClient.getTransactionReceipt({ hash: h }).catch((e: unknown) => {
            if (e instanceof TransactionReceiptNotFoundError) return null;
            throw e;
          }),
        sleep,
      });
      await settleRun(frozen, afterCheck(plan, step, r, nowMs()));
    } catch (error) {
      if (alive.current) setNote(`Still not confirmed (${firstLine(error)}). Check again in a moment; nothing new can be signed until then.`);
    } finally {
      setRechecking(false);
      refresh();
    }
  }

  function reset() {
    setFrozen(null);
    setPhase({ kind: "idle" });
    setNote(null);
    setRan(null);
  }

  return { phase, frozen, note, ran, rechecking, busy: isBusy(phase) || frozen !== null && phase.kind === "idle", sign, sendAnyway, recheck, reset, shownPhase: (preparedAt: number) => phaseNow(phase, preparedAt) };
}
