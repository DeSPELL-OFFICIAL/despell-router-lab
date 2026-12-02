"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { getAddress, isAddressEqual, TransactionReceiptNotFoundError, type Address, type Hex } from "viem";
import { useConnection, useSendTransaction, useSwitchChain } from "wagmi";
import type { Outcome, Prerequisite } from "@/components/sign-card/sign-card";
import { useWalletPicker } from "@/components/wallet/providers";
import { buyTxUrl, type BuyChain } from "@/lib/cmc-buy/chains";
import { QUOTE_TTL_MS } from "@/lib/cmc-buy/limits";
import { afterBuyRecheck, afterBuySigning } from "@/lib/cmc-buy/outcome";
import { buildBuyPlan, type BuyPlan } from "@/lib/cmc-buy/plan";
import { buyClient, readBuyWallet } from "@/lib/cmc-buy/read";
import { simulateBuy, type BuySimulation } from "@/lib/cmc-buy/simulate";
import type { BuyCardState, QuoteReady } from "@/lib/cmc-buy/view";
import { fmtUnits } from "@/lib/swap/format";
import { firstLine, type CardUpdate } from "@/lib/swap/outcome";
import { recheckUnconfirmed, runSigning, type Replacement, type WaitResult } from "@/lib/swap/sign-loop";
import { effectivePhase as phaseOnScreen, type Phase } from "@/lib/swap/view";
import { quoteWrapperBuy } from "./actions";

/*
  One buy card's life: LI.FI quote for the connected wallet (from our
  server, which checks it) -> plan of exact approval + swap -> simulation of
  that plan from the wallet's address -> sign one by one -> what arrived.

  The quote is asked for once per card, amount and wallet, and again only
  when the buyer asks (LI.FI's rate limit is shared with the ranking). It can
  be signed for QUOTE_TTL_MS minus a minute. The plan is rebuilt and
  simulated again every REFRESH_MS on the latest block, and once more before
  every transaction (lib/swap/sign-loop.ts). When signing starts the plan and
  its simulation are frozen, as on the swap cards.
*/

const REFRESH_MS = 20_000;
const nowMs = () => Date.now();

type Quoted = { ready: QuoteReady; receivedAt: number };
type Prepared = { quoteKey: string; plan: BuyPlan; simulation: BuySimulation };
type Frozen = { plan: BuyPlan; simulation: Extract<BuySimulation, { ok: true }> };

export type UseBuyArgs = {
  chain: BuyChain;
  tokenAddress: string;
  symbol: string;
  /** The stock the list was measured for. */
  stock?: string;
  amountUsd: number;
};

export function useBuy({ chain, tokenAddress, symbol, stock, amountUsd }: UseBuyArgs) {
  const client = buyClient(chain);
  const token = getAddress(tokenAddress);
  const connection = useConnection();
  const account: Address | null = connection.address ?? null;
  const send = useSendTransaction();
  const switchChain = useSwitchChain();
  const picker = useWalletPicker();
  const queryClient = useQueryClient();

  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  /** Bumped by [Get a new quote] and [Buy again]. */
  const [round, setRound] = useState(0);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const busy = frozen !== null;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const quoteQ = useQuery({
    queryKey: ["cmc-buy-quote", chain.id, token, amountUsd, account, stock ?? null, round],
    queryFn: async (): Promise<Quoted> => {
      const r = await quoteWrapperBuy({ chainId: chain.id, tokenAddress: token, amountUsd, account: account!, stock });
      if (r.status !== "ready") throw new Error(r.message);
      return { ready: r, receivedAt: nowMs() };
    },
    enabled: Boolean(account) && !busy,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const quoted = quoteQ.data && quoteQ.data.ready.quote.account.toLowerCase() === account?.toLowerCase() ? quoteQ.data : null;
  const quoteKey = quoted ? `${quoted.ready.quote.id}:${quoted.receivedAt}` : null;
  const deadline = quoted ? Math.floor((quoted.receivedAt + QUOTE_TTL_MS) / 1000) : null;

  // Flips once the quote can no longer be signed (a minute before its deadline, as runSigning stops).
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  useEffect(() => {
    if (!quoteKey || deadline === null) return;
    const wait = (deadline - 60) * 1000 - nowMs();
    const timer = setTimeout(() => setExpiredKey(quoteKey), Math.max(wait, 0));
    return () => clearTimeout(timer);
  }, [quoteKey, deadline]);
  const quoteExpired = quoteKey !== null && expiredKey === quoteKey;

  const walletKey = ["cmc-buy-wallet", chain.id, token, account] as const;
  const walletQ = useQuery({
    queryKey: walletKey,
    queryFn: () => readBuyWallet(client, chain, token, account!),
    enabled: Boolean(account),
    refetchInterval: busy ? false : REFRESH_MS,
  });
  const wallet = walletQ.data && account && isAddressEqual(walletQ.data.account, account) ? walletQ.data : null;

  const prepQ = useQuery({
    queryKey: ["cmc-buy-prep", chain.id, quoteKey, wallet ? `${wallet.usdcBalance}:${wallet.allowance}` : null],
    queryFn: async (): Promise<Prepared> => {
      const plan = buildBuyPlan({ quote: quoted!.ready.quote, wallet: wallet!, quotedAtMs: quoted!.receivedAt });
      return { quoteKey: quoteKey!, plan, simulation: await simulateBuy(client, plan) };
    },
    enabled: Boolean(quoted && wallet && account) && !busy && !quoteExpired,
    refetchInterval: busy || quoteExpired ? false : REFRESH_MS,
    retry: false,
    // Keep the last pair on screen while the next is built, but only for the same quote: another amount is another card.
    placeholderData: (prev) => (prev && prev.quoteKey === quoteKey ? prev : undefined),
  });

  const effectivePhase: Phase = phaseOnScreen(phase, prepQ.dataUpdatedAt);
  const prepared = prepQ.data && prepQ.data.quoteKey === quoteKey && account && isAddressEqual(prepQ.data.plan.account, account) ? prepQ.data : null;
  const current = frozen ?? prepared;

  const state: BuyCardState = {
    chain,
    symbol,
    amountUsd,
    quote: quoted?.ready ?? null,
    quoteError: quoteQ.error ? firstLine(quoteQ.error) : null,
    quoteExpired: quoteExpired && !frozen,
    quoteDeadline: deadline,
    account,
    wallet,
    prepError: walletQ.error && !wallet ? `could not read the wallet: ${firstLine(walletQ.error)}` : prepQ.error && !prepared ? firstLine(prepQ.error) : null,
    stale: !frozen && prepQ.isPlaceholderData,
    plan: current?.plan ?? null,
    simulation: current?.simulation ?? null,
    phase: effectivePhase,
  };

  async function waitFor(hash: Hex, timeout?: number): Promise<WaitResult> {
    const seen: { replacement: Replacement | null } = { replacement: null };
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout,
      onReplaced: (r) => {
        seen.replacement = { reason: r.reason, to: r.transaction.to, data: r.transaction.input, value: r.transaction.value };
      },
    });
    return { receipt, replacement: seen.replacement };
  }

  function apply(update: CardUpdate) {
    if (update.frozen === "release") setFrozen(null);
    if (update.phase) setPhase(update.phase);
    setNotice(update.notice);
  }

  async function sign() {
    const pair = prepared;
    if (inFlight.current || !pair || prepQ.isPlaceholderData || !account || quoteExpired) return;
    const { plan, simulation } = pair;
    if (!simulation.ok || simulation.planId !== plan.id || !isAddressEqual(plan.account, account) || connection.chainId !== chain.id) return;
    inFlight.current = true;
    setNotice(null);
    setFrozen({ plan, simulation });
    try {
      const result = await runSigning(plan, {
        simulate: (from, minBlock) => simulateBuy(client, plan, from, minBlock),
        send: (tx) => send.mutateAsync({ account: plan.account, chainId: chain.id, to: tx.to, data: tx.data, value: tx.value }),
        wait: (hash) => waitFor(hash),
        nonceOf: (hash) => client.getTransaction({ hash }).then((t) => t.nonce),
        stopReason: () => (!alive.current ? "the card was closed" : null),
        onPhase: (p) => {
          if (alive.current) setPhase(p);
        },
        nowMs,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      });
      if (alive.current) apply(afterBuySigning(plan, result, nowMs()));
    } catch (error) {
      // runSigning returns its outcomes; this is a bug path. Stay locked until reload (no `at`): what was sent is unknown.
      if (alive.current) {
        setPhase({ kind: "blocked", reason: "signing stopped on an unexpected error" });
        setNotice(`Signing stopped on an unexpected error: ${firstLine(error)}. Check your wallet's activity, then reload the page.`);
      }
    } finally {
      inFlight.current = false;
      void queryClient.invalidateQueries({ queryKey: walletKey });
    }
  }

  async function recheck() {
    if (!frozen || effectivePhase.kind !== "unconfirmed" || rechecking) return;
    const { plan } = frozen;
    const { step, hash, nonce } = effectivePhase;
    setRechecking(true);
    try {
      const r = await recheckUnconfirmed(plan, step, hash, nonce, {
        wait: (h) => waitFor(h, 15_000),
        nonceOf: (h) => client.getTransaction({ hash: h }).then((t) => t.nonce),
        latestNonce: () => client.getTransactionCount({ address: plan.account, blockTag: "latest" }),
        receipt: (h) =>
          client.getTransactionReceipt({ hash: h }).catch((e: unknown) => {
            if (e instanceof TransactionReceiptNotFoundError) return null;
            throw e;
          }),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      if (alive.current) apply(afterBuyRecheck(plan, step, r, nowMs()));
    } catch (error) {
      if (alive.current) setNotice(`Still not confirmed (${firstLine(error)}). Check again in a moment, or check it on the explorer and reload the page; nothing new can be signed until then.`);
    } finally {
      setRechecking(false);
      void queryClient.invalidateQueries({ queryKey: walletKey });
    }
  }

  /** A fresh quote (and plan) for the same card. */
  function newQuote() {
    setFrozen(null);
    setPhase({ kind: "idle" });
    setNotice(null);
    setRound((n) => n + 1);
  }

  // A released transaction (blocked with no `at`): a new quote would clear it, so none is offered until reload.
  const heldUntilReload = effectivePhase.kind === "blocked" && effectivePhase.at === undefined;
  let prerequisite: Prerequisite | undefined;
  if (effectivePhase.kind === "unconfirmed") {
    prerequisite = { label: rechecking ? "Checking…" : "Check again", onClick: () => void recheck(), busy: rechecking };
  } else if (!account) {
    prerequisite = { label: "Connect wallet", onClick: () => picker.setOpen(true), busy: connection.status === "connecting" };
  } else if (connection.chainId !== chain.id && !busy) {
    prerequisite = {
      label: `Switch to ${chain.name}`,
      onClick: () => switchChain.mutate({ chainId: chain.id }, { onError: (e) => setNotice(`Network not switched: ${firstLine(e)}`) }),
      busy: switchChain.isPending,
    };
  } else if (!busy && !heldUntilReload && effectivePhase.kind !== "done" && (quoteExpired || (quoteQ.error && !quoted))) {
    prerequisite = { label: "Get a new quote", onClick: newQuote, busy: quoteQ.isFetching };
  }

  let outcome: Outcome | undefined;
  if (effectivePhase.kind === "done" && frozen) {
    const got = effectivePhase.received;
    outcome = {
      received: {
        amount: got === null ? "see transaction" : `+${fmtUnits(got, frozen.plan.token.decimals, 8)}`,
        token: got === null ? "" : symbol,
        chain: chain.name,
        note: `block ${effectivePhase.block}`,
      },
      tx: { hash: effectivePhase.hash, href: buyTxUrl(chain, effectivePhase.hash) },
      again: { label: "Buy again", onClick: newQuote },
    };
  }

  const shownHash = (effectivePhase.kind === "failed" || effectivePhase.kind === "unconfirmed") && effectivePhase.hash ? effectivePhase.hash : null;

  return {
    state,
    sign,
    newQuote,
    busy,
    prerequisite,
    outcome,
    notice,
    quoting: quoteQ.isFetching,
    txLink: shownHash ? buyTxUrl(chain, shownHash) : null,
  };
}
