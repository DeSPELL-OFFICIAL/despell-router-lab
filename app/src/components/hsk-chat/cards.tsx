"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatUnits, parseUnits, recoverTypedDataAddress, size } from "viem";
import { useConnection, usePublicClient, useSendTransaction, useSignTypedData, useSwitchChain } from "wagmi";
import { SignCard } from "@/components/sign-card/sign-card";
import { LAB_CHAINS } from "@/components/wallet/config";
import {
  BASE_WETH,
  checkComparison,
  checkOffers,
  checkPayment,
  checkPaymentToSign,
  checkRecord,
  checkSettle,
  checkSettleTx,
  checkSwap,
  checkUncompared,
  checkVerdict,
  HASHKEY_CHAIN_ID,
  promiseResult,
  type Check,
} from "@/lib/hsk-chat/checks";
import { chainIo } from "@/lib/hsk-chat/chain-io";
import { checkPaymentAgain, finalizePayment, NO_TXS, preparePayment, StepError, submitPayment, type Held, type PayIo, type PayPhase } from "@/lib/hsk-chat/payment-steps";
import { askForRecord, askSettlementAgain, canAskAgain, canSettle, readReceiptAgain, sendTarget, sendTx as sendOnce, SETTLE_TEXT, type SendIo, type TxSend } from "@/lib/hsk-chat/settle-steps";
import { mergeState, type HskState } from "@/lib/hsk-chat/state";
import { swapReceived } from "@/lib/hsk-chat/swap-received";
import { EMPTY_PROGRESS, isComplete, readPendingReceipt, sendSwapSteps, type SwapProgress } from "@/lib/hsk-chat/swap-steps";
import { toViemTypedData } from "@/lib/hsk-chat/typed-data";
import type { ComparisonCard, Hex, OffersCard, PastSale, PaymentCard, SellerOffer, SettleCard, SwapCardValues, TxRequest, Uncompared, VerdictCard } from "@/lib/hsk-chat/types";
import { chainLogo, routeLogo, tokenLogo, vendorLogo } from "@/lib/hsk-logos/logos";
import { Badges, CardShell, CheckBox, Pill, Row, short, trimAmount } from "./card-parts";
import { Logo, NetworkName, testWord, TokenValue } from "./logo";

/*
  The six cards of the /hsk chat. Each one is drawn from its tool answer only
  and checks that answer against the earlier answers of the same commitment
  (checks.ts) before any button turns on. Signatures go from the wallet to the
  card and from the card to the server as message metadata; the model never
  handles them.
*/

export type CardContext = {
  account?: Hex;
  commitment?: OffersCard;
  comparison?: ComparisonCard;
  verdict?: VerdictCard;
  /** The payment card of this commitment: the verdict must name its escrow order. */
  payment?: PaymentCard;
  /** Already reported to the chat (payment paid, verdict signed) and not refused since. */
  reported: boolean;
  /** The verdict signature the tools refused (bad_signature), if any: the verdict card offers to sign again. */
  rejectedSig?: Hex | null;
  /** The verdict signature this conversation reported for this commitment. */
  verdictSig?: Hex | null;
  /** The amount this commitment's payment card reported as paid. */
  paidRaw?: string;
  /** The chat is answering: hold buttons that would report. */
  chatBusy: boolean;
  openWallet: () => void;
  /** Tell the chat: the payment is confirmed (with the flow, so the server can check it) or the verdict is signed. */
  report: (proof: { signature?: Hex; flowId?: string; amountRaw?: string; state?: HskState }) => void;
  /** This commitment's signed state so far (state.ts), sent with every card step. */
  state?: HskState;
  /** Tell the chat a transaction was confirmed: it adds a line to the log itself, without calling the model. */
  confirmed?: (line: ConfirmedLineData) => void;
};

const HSK_EXPLORER = "https://hsk.blockscout.com";

const TX_EXPLORERS = new Map<number, string>([
  [8453, "https://base.blockscout.com"],
  [HASHKEY_CHAIN_ID, HSK_EXPLORER],
  [11155111, "https://sepolia.etherscan.io"],
]);

/** A transaction on its explorer (Base, HashKey Chain, Ethereum Sepolia); null for a chain this page does not know, never a guessed link. */
export function explorerTx(chainId: number, hash: string): string | null {
  const base = TX_EXPLORERS.get(chainId);
  return base ? `${base}/tx/${hash}` : null;
}

/** A line a card adds to the chat log when its transaction is confirmed. The page writes it; the model is not called. */
export type ConfirmedLineData = { kind: "swap" | "record" | "settle"; chainId: number; hash: Hex };

function useNow(): number {
  // Checked once when the card draws; the server checks expiry again on every tool call.
  const [now] = useState(() => Date.now());
  return now;
}

function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/reject|denied|cancel/i.test(msg)) return "Declined in your wallet. Nothing was signed.";
  return "The wallet did not sign.";
}

/** An offer's line: what it claims, and where it stands. A refund counts only once the person signed its verdict. */
function offerStatus(sellerId: string, status: SellerOffer["status"], past: PastSale[], signed: ReadonlySet<string>): string {
  if (status === "chosen") return "picked";
  if (status === "open") return "open";
  if (status === "no_offer") return "no offer this time";
  const sale = past.find((p) => p.sellerId === sellerId);
  return sale && !signed.has(sale.commitmentId) ? "refund: waiting for your signature" : "refund signed";
}

const REFUND_REASON: Record<PastSale["refundReason"], string> = { promise_broken: "the promise was broken", not_best: "it was not within its claim" };

/** The three sellers' offers side by side and the pick, before paying. Everything that would say what is sold is still sealed. */
export function OffersView({ card, signed = new Set() }: { card: OffersCard; signed?: ReadonlySet<string> }) {
  const now = useNow();
  const check = checkOffers(card, now);
  const left = Math.max(0, card.expiresAt - Math.floor(now / 1000));
  // A renewed round leaves out the refunded sellers; they are still shown.
  const gone = card.past.filter((p) => !card.offers.some((o) => o.sellerId === p.sellerId));
  const rows: SellerOffer[] = [...card.offers, ...gone.map((p) => ({ sellerId: p.sellerId, name: p.name, toleranceBps: null, promiseHash: null, status: "refunded" as const }))];
  return (
    <CardShell title="Sellers' offers" scope={`· ${card.chain.name} · block ${card.blockNumber}`} kind="seller_offers" meta={<Pill>{card.router.status.replace("_", " ")}</Pill>}>
      <div className="lab-table-wrap">
        <table className="lab-table hsk-table">
          <thead>
            <tr>
              <th scope="col">Seller</th>
              <th scope="col">Claims</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.sellerId} data-seller={o.sellerId} data-status={o.status} data-sold={o.status === "chosen" || undefined}>
                <td>{o.name}</td>
                <td>{o.toleranceBps === null ? "—" : `within ${o.toleranceBps} bps of the best`}</td>
                <td>{offerStatus(o.sellerId, o.status, card.past, signed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="ds-rows">
        <Row k="Sends" note="for WETH">
          <TokenValue chainId={card.chain.id} address={card.sell.address}>
            {card.sell.formatted} {card.sell.token}
          </TokenValue>
        </Row>
        <Row k="Pick">
          {card.choice.name}: {card.choice.reason}
        </Row>
        <Row k="Route">opened after you pay the fee</Row>
        <Row k="Fee" note={`paid via ${card.fee.paidVia}`}>
          {card.fee.formatted} {card.fee.token}
        </Row>
        <Row k="Expires" note={left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left at draw` : "expired"}>
          {new Date(card.expiresAt * 1000).toISOString().slice(11, 19)} UTC
        </Row>
        {card.past.map((p) => (
          <Row key={p.commitmentId} k="Before">
            {p.name}: {REFUND_REASON[p.refundReason]} at block {p.blockNumber}
          </Row>
        ))}
      </div>
      {card.renewed && <p className="hsk-basis">The earlier offers were about to expire or their block was getting too old, so the sellers left were asked again at a new block.</p>}
      <p className="hsk-basis">{card.demo.note}</p>
      <Badges badges={card.badges} />
      <CheckBox
        check={check}
        okTitle="The pick adds up"
        items="· block hash · sellers left · hash"
        detail={[
          ["Block hash", card.choice.blockHash],
          ["Rule", card.choice.rule === "only_one_left" ? "the only seller left" : `block hash mod ${card.choice.of} = ${card.choice.index}, in order of seller id`],
          ["Promise hash", card.promiseHash],
          ["Router", card.router.address],
          ["Router signature", card.router.signature ?? card.router.status],
        ]}
      />
    </CardShell>
  );
}

async function cardAction(action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  // Same route as the chat, so the step reaches the server instance holding this payment (card-action.ts).
  const res = await fetch("/api/hsk/chat?card=1", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args }),
    // Past the function's own 60 seconds no answer comes any more.
    signal: AbortSignal.timeout(65_000),
  }).catch(() => {
    throw new StepError("no_answer", "The server did not answer.");
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!json || json.ok !== true) throw new StepError(typeof json?.error === "string" ? json.error : "", typeof json?.message === "string" ? json.message : "The step failed.");
  // The tools answer card actions as { ok, card: {...}, state }; the stand-in tools answer flat. Read both the same way,
  // keeping the answer's signed state apart from the card's own fields.
  const card = json.card && typeof json.card === "object" ? (json.card as Record<string, unknown>) : {};
  return { ...json, ...card, state: json.state };
}

/** A chain this page can move a wallet to (wallet/config.ts). */
const labChain = (id: number) => LAB_CHAINS.find((c) => c.id === id);

/** The network to sign a checked request on; null while there is none to sign, or when it does not pass its check. Exported for tests. */
export function signChainOf(phase: PayPhase, signOk: boolean, simulated: boolean): number | null {
  return phase.kind === "prepared" && signOk && !simulated ? Number(phase.prep.typedData.domain.chainId) : null;
}

export type PayButton = { label: string; do: "connect" | "prepare" | "switch" | "sign" | "finalize" | "submit" | "check" | "none"; disabled: boolean };

/** The payment card's one button; null where nothing is left to press. Exported for tests. */
export function payButton(
  phase: PayPhase,
  s: { hasAccount: boolean; checkOk: boolean; chatBusy: boolean; simulated: boolean; signOk: boolean; /** The network the request is signed on, when the wallet is on another one. */ switchTo: string | null },
): PayButton | null {
  if (phase.kind === "paid" || phase.kind === "failed") return null;
  if (phase.kind === "working" || phase.kind === "waiting") return { label: phase.label, do: "none", disabled: true };
  // A submitted payment is only asked about, with or without a wallet connected.
  if (phase.kind === "stopped") return { label: "Check again", do: "check", disabled: false };
  if (!s.hasAccount) return { label: "Connect wallet", do: "connect", disabled: false };
  switch (phase.kind) {
    case "idle":
      return { label: "Pay route fee", do: "prepare", disabled: !s.checkOk || s.chatBusy };
    case "prepared":
      if (!s.signOk) return { label: "Check again", do: "prepare", disabled: false };
      if (s.switchTo) return { label: `Switch to ${s.switchTo}`, do: "switch", disabled: false };
      return { label: s.simulated ? "Sign (simulated, no value)" : "Sign payment", do: "sign", disabled: false };
    case "signed":
      return { label: "Send the signature again", do: "finalize", disabled: false };
    case "confirm":
      return { label: "Submit payment", do: "submit", disabled: false };
    case "error":
      return { label: "Try again", do: "prepare", disabled: false };
  }
}

/** The settlement network's name, as the settlement card gives it. */
export const networkName = (card: PaymentCard): string => card.settlement.name ?? card.settlement.network;

/** The exact amount, from its base units; where it is not the price's own figure, whose amount it is. Exported for tests. */
export function PaymentAmount({ card, raw, token }: { card: PaymentCard; raw: string; token: string }) {
  const exact = /^\d{1,78}$/.test(raw) ? formatUnits(BigInt(raw), card.settlement.decimals) : null;
  const own = exact !== null && parseUnits(card.price.usd, card.settlement.decimals).toString() === raw;
  return (
    <Row k="Amount" note={own || exact === null ? undefined : `HSP’s amount for ${card.price.usd} USD`}>
      <Logo name={tokenLogo(card.settlement.chainId, card.settlement.token)} />
      <strong className="hsk-amount">{exact === null ? "cannot be read" : `${exact} ${testWord(card.settlement.chainId)}${token}`}</strong>
    </Row>
  );
}

export function PaymentView({ card, ctx }: { card: PaymentCard; ctx: CardContext }) {
  const [phase, setPhase] = useState<PayPhase>(ctx.reported ? { kind: "paid", txs: NO_TXS, amountRaw: ctx.paidRaw ?? null } : { kind: "idle" });
  const sign = useSignTypedData();
  const connection = useConnection();
  const switchChain = useSwitchChain();
  const check = checkPayment(card, ctx.commitment);
  const simulated = card.mode.hsp === "simulated";
  // The payment state (state.p) the card's own steps advance; every step sends the commitment's state with it.
  const payState = useRef<HskState>({});
  const held = useRef<Held>({ prep: null, signature: null, confirmed: null });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // One step chain at a time: a second press while one runs does nothing.
  const running = useRef(false);

  const io: PayIo = {
    step: async (action, args) => {
      const answer = await cardAction(action, { commitmentId: card.commitmentId, flowId: card.flowId, ...args, state: { ...ctx.state, ...payState.current } });
      payState.current = mergeState(payState.current, answer.state);
      return answer;
    },
    set: (p) => {
      if (alive.current) setPhase(p);
    },
    paid: (amountRaw) => ctx.report({ flowId: card.flowId, ...(amountRaw ? { amountRaw } : {}), state: { ...ctx.state, ...payState.current } }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    until: (ctx.commitment?.expiresAt ?? 0) * 1000,
    alive: () => alive.current,
  };

  const signPayment = async () => {
    const prep = held.current.prep;
    if (!prep || !ctx.commitment || !ctx.account) return;
    const c = checkPaymentToSign(prep, card, ctx.commitment, ctx.account);
    if (!c.ok) return setPhase({ kind: "error", message: c.problems.join(" ") });
    setPhase({ kind: "working", label: "Waiting for your wallet…" });
    try {
      held.current.signature = await sign.mutateAsync({ account: ctx.account, ...toViemTypedData(prep.typedData) });
    } catch (e) {
      return setPhase({ kind: "error", message: errorText(e) });
    }
    return finalizePayment(io, held.current);
  };

  const prep = phase.kind === "prepared" ? phase.prep : null;
  const toSign = prep && ctx.commitment ? checkPaymentToSign(prep, card, ctx.commitment, ctx.account) : null;
  // Only ever the network the checked request itself names (checkPaymentToSign ties it to the card's settlement network).
  const signChain = signChainOf(phase, Boolean(toSign?.ok), simulated);
  const away = signChain !== null && connection.chainId !== signChain;
  const target = away ? labChain(signChain) : undefined;
  const paid = phase.kind === "paid" || ctx.reported;
  const btn = paid ? null : payButton(phase, { hasAccount: Boolean(ctx.account), checkOk: check.ok, chatBusy: ctx.chatBusy, simulated, signOk: Boolean(toSign?.ok), switchTo: away ? (target?.name ?? null) : null });
  const stuck = away && !target;

  const press = async () => {
    if (!btn || running.current) return;
    if (btn.do === "connect") return ctx.openWallet();
    if (btn.do === "switch") return signChain !== null && target ? switchChain.mutate({ chainId: target.id }) : undefined;
    running.current = true;
    try {
      if (btn.do === "prepare" && ctx.account) await preparePayment(io, held.current, ctx.account);
      if (btn.do === "sign") await signPayment();
      if (btn.do === "finalize") await finalizePayment(io, held.current);
      if (btn.do === "submit") await submitPayment(io, held.current);
      if (btn.do === "check") await checkPaymentAgain(io, held.current);
    } finally {
      running.current = false;
    }
  };

  const shown = phase.kind === "prepared" || phase.kind === "confirm" ? phase.prep : null;
  const paidAmount = ctx.paidRaw ?? (phase.kind === "paid" ? phase.amountRaw : null);
  const txs = "txs" in phase ? phase.txs : NO_TXS;
  const link = (hash: Hex) => {
    const href = explorerTx(card.settlement.chainId, hash);
    return href ? (
      <a className="ds-mono" href={href} target="_blank" rel="noreferrer">
        {short(hash, 10, 6)}
      </a>
    ) : (
      <span className="ds-mono">{short(hash, 10, 6)}</span>
    );
  };
  const trouble =
    phase.kind === "error" || phase.kind === "stopped" || phase.kind === "failed" || phase.kind === "signed" || phase.kind === "confirm"
      ? phase.message
      : toSign && !toSign.ok
        ? toSign.problems.join(" ")
        : stuck
          ? `This page cannot switch your wallet to chain ${signChain}.`
          : switchChain.error && away
            ? "The wallet did not switch networks. Switch it there, then sign."
            : undefined;
  return (
    <CardShell title="Pay for the route" scope={`· HSP${simulated ? " (simulated)" : ""}`} kind="hsp_payment" meta={paid ? <Pill accent>Paid</Pill> : <Pill>Signature 1/2</Pill>}>
      <div className="ds-rows">
        <Row k="Price">{card.price.usd} USD</Row>
        <Row k="Pays to" note={<NetworkName chainId={card.settlement.chainId} name={networkName(card)} />}>
          <span className="ds-mono">{short(card.payTo)}</span>
        </Row>
        <Row k="Order">
          <span className="ds-mono">{short(card.orderId, 10, 6)}</span>
        </Row>
        {shown && (
          <>
            <Row k="Payer">
              <span className="ds-mono">{short(shown.payer)}</span>
            </Row>
            <PaymentAmount card={card} raw={shown.amount.raw} token={shown.amount.token} />
          </>
        )}
        {!shown && paidAmount && <PaymentAmount card={card} raw={paidAmount} token="USDC" />}
      </div>
      <Badges badges={card.badges} />
      <CheckBox check={check} okTitle="Payment matches the promise" items="· router · order" detail={[["Flow", card.flowId], ["Router", `${card.router.address} · ${card.router.status}`]]} />
      {paid ? (
        <p className="ds-footline" role="status">
          <span>
            HSP confirmed the payment{txs.payment ? <> · {link(txs.payment)}</> : simulated ? " (simulated, nothing moved)" : ""}
            {txs.register ? <> · registered with the escrow {link(txs.register)}</> : null}.
          </span>
        </p>
      ) : (
        btn && (
          <div className="ds-actions" data-row="actions">
            <button type="button" className="ds-btn is-lg is-primary" data-action="pay" data-do={btn.do} disabled={btn.disabled || stuck || (btn.do === "switch" && switchChain.isPending)} onClick={() => void press()}>
              {btn.label}
            </button>
          </div>
        )
      )}
      {phase.kind === "confirm" && (
        <p className="ds-footline">
          Check once more: {formatUnits(BigInt(phase.confirmed.amountRaw), card.settlement.decimals)} {testWord(card.settlement.chainId)}
          {phase.prep.amount.token} from {short(phase.confirmed.payer)} to{" "}
          {short(phase.confirmed.payTo)}.
        </p>
      )}
      {!paid && txs.payment && <p className="ds-footline">Payment transaction {link(txs.payment)}</p>}
      {!paid && txs.register && <p className="ds-footline">Escrow registration {link(txs.register)}</p>}
      {!paid && trouble && (
        <p className="ds-footline hsk-error" role="alert">
          {trouble}
        </p>
      )}
    </CardShell>
  );
}

const VERDICT_TEXT: Record<string, string> = { best: "Best", within_tolerance: "Within tolerance", worse: "Worse", reverted: "Reverted" };

/** Counted from the rows (checks.ts); the answer's own word only when its promise card is not at hand. Null when there is none. */
function countedPromise(card: Uncompared, commitment: OffersCard | undefined) {
  return commitment ? promiseResult(card, commitment) : (card.promise ?? null);
}

/** "Best" only when the promise was kept and the sold route really gave the most; a route passed by the noise or the own-quote allowance says so. */
export function comparisonPill(card: ComparisonCard, commitment?: OffersCard): string {
  const promise = countedPromise(card, commitment);
  if (!promise) return "Promise not checked";
  if (!promise.kept) return "Promise broken";
  return card.sold.verdict === "best" && card.sold.diffBps !== 0 ? "Within allowance" : VERDICT_TEXT[card.sold.verdict] ?? "";
}

function promiseNote(promise: ReturnType<typeof countedPromise>): string | undefined {
  if (!promise || promise.shortBps === null) return undefined;
  if (promise.shortBps === 0) return "at least what was promised";
  return `${-promise.shortBps} bps less than promised${promise.noiseBand ? ", inside 2 bps noise" : ""}`;
}

/** The seller and source, every row measured, and the promise: what a paid sale shows once opened. */
function Opened({ card, promise }: { card: Uncompared; promise: ReturnType<typeof countedPromise> }) {
  return (
    <>
        {card.seller && (
          <div className="ds-rows">
            <Row k="Seller" note="opened after payment">
              <span>
                {card.seller.name}, routes through{" "}
                <span className="hsk-source">
                  <Logo name={routeLogo(card.seller.source, card.route?.to)} />
                  {card.seller.source}
                </span>
              </span>
            </Row>
          </div>
        )}
        <div className="lab-table-wrap">
          <table className="lab-table hsk-table">
            <thead>
              <tr>
                <th scope="col">Route</th>
                <th scope="col">WETH out</th>
                <th scope="col">vs best</th>
              </tr>
            </thead>
            <tbody>
              {card.rows.map((r) => (
                <tr key={r.label} data-sold={r.sold || undefined} data-verdict={r.verdict}>
                  <td>
                    {r.sold ? <b>Sold · </b> : r.source === "seller" ? <span className="ds-dim">Seller · </span> : r.source === "buyer" ? <span className="ds-dim">Yours · </span> : null}
                    <Logo name={r.sold ? routeLogo(r.vendor, card.route?.to) : vendorLogo(r.vendor)} />
                    {r.name}
                    {r.revert ? <span className="ds-dim"> · reverted: {r.revert.untrusted_text}</span> : null}
                  </td>
                  <td className="ds-tnum" title={r.out?.formatted}>{r.out ? trimAmount(r.out.formatted) : "—"}</td>
                  <td className="ds-tnum">{r.diffBps === null ? "—" : r.diffBps === 0 ? "best" : `${r.diffBps} bps`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="ds-rows">
          <Row k="Promise" note={promiseNote(promise)}>
            {!promise ? "not checked" : promise.kept ? "kept" : "broken"}
            {card.promise ? `: promised ${trimAmount(card.promise.promised.formatted)}, gave ${card.promise.measured ? trimAmount(card.promise.measured.formatted) : "nothing (reverted)"}` : ""}
          </Row>
        </div>
    </>
  );
}

/** A paid sale whose promise was kept but that has too little to compare: no verdict, nothing to sign. */
export function UncomparedView({ card, message, commitment }: { card: Uncompared; message: string; commitment: OffersCard | undefined }) {
  const check = checkUncompared(card, commitment);
  return (
    <CardShell title="Same-block check" scope={`· block ${card.blockNumber}`} kind="uncompared" meta={<Pill>Cannot be compared</Pill>}>
      <Opened card={card} promise={countedPromise(card, commitment)} />
      <p className="hsk-basis">{message}</p>
      {commitment && <Badges badges={commitment.badges} />}
      <CheckBox check={check} okTitle="Too little to compare" items="· promise · rows" detail={[["Promise hash", card.promiseHash]]} />
    </CardShell>
  );
}

export function ComparisonView({ card, ctx }: { card: ComparisonCard; ctx: CardContext }) {
  const check = checkComparison(card, ctx.commitment);
  const promise = countedPromise(card, ctx.commitment);
  const tone = !promise?.kept ? "stop" : card.sold.verdict === "best" ? "ok" : card.sold.verdict === "within_tolerance" ? "partial" : "stop";
  return (
    <CardShell title="Same-block check" scope={`· ${card.chain.name} · block ${card.blockNumber}`} kind="same_block_comparison" meta={<Pill accent={tone === "ok"}>{comparisonPill(card, ctx.commitment)}</Pill>}>
      <p className="hsk-basis">{card.basis}. Tolerance {card.toleranceBps} bps.</p>
      <Opened card={card} promise={promise} />
      {card.vendorFailures.length > 0 && (
        <p className="hsk-basis">Not measured: {card.vendorFailures.map((f) => `${f.vendor} (${f.reason.untrusted_text})`).join(", ")}</p>
      )}
      <Badges badges={card.badges} />
      <CheckBox
        check={check}
        okTitle="Same block as the promise"
        items={`· sold route ${card.sold.diffBps === null ? "reverted" : card.sold.diffBps === 0 ? "is the best" : `${card.sold.diffBps} bps`}${
          card.sold.freshAllowance && card.sold.judgedDiffBps != null ? `, judged ${card.sold.judgedDiffBps} bps (own-quote allowance)` : ""
        }${card.sold.noiseBand ? " (inside 2 bps noise)" : ""}`}
        detail={[
          ["Promise hash", card.promiseHash],
          ...(card.tca
            ? ([
                ["TCA struct hash", card.tca.structHash],
                ["Sold route hash", card.tca.message.routeHash],
                ["Best route hash", card.tca.message.bestRouteHash],
              ] as const)
            : []),
        ]}
      />
    </CardShell>
  );
}

export function VerdictView({ card, ctx }: { card: VerdictCard; ctx: CardContext }) {
  const sign = useSignTypedData();
  const [state, setState] = useState<{ kind: "idle" | "signing" | "signed" | "error"; message?: string; signature?: Hex }>(ctx.reported ? { kind: "signed" } : { kind: "idle" });
  const check = checkVerdict(card, ctx.commitment, ctx.comparison, ctx.payment, ctx.paidRaw);
  const wrongWallet = Boolean(ctx.account) && ctx.account!.toLowerCase() !== card.signer.toLowerCase();
  // A signature the tools refused does not count: the card offers to sign again.
  const signed = ctx.reported || (state.kind === "signed" && Boolean(state.signature) && state.signature !== ctx.rejectedSig);
  const rejected = Boolean(ctx.rejectedSig) && !signed;

  const onSign = async () => {
    if (!ctx.account || wrongWallet || !check.ok) return;
    setState({ kind: "signing" });
    try {
      const doc = toViemTypedData(card.typedData);
      const signature = await sign.mutateAsync({ account: ctx.account, ...doc });
      // An account's 65-byte signature is checked here before it is reported; a contract wallet's (ERC-1271) longer one
      // can only be checked on chain, which the tools do. The server checks either kind again.
      if (size(signature) === 65) {
        const by = await recoverTypedDataAddress({ ...doc, signature });
        if (by.toLowerCase() !== card.signer.toLowerCase()) throw new Error("The signature is not from the payer.");
      }
      setState({ kind: "signed", signature });
      ctx.report({ signature });
    } catch (e) {
      setState({ kind: "error", message: errorText(e) });
    }
  };

  // The split is in what the fee was paid in.
  const paid = ctx.payment?.settlement;
  const title = card.verdict === "buy" ? "Verdict: buy" : card.verdict === "partial" ? "Verdict: partial" : "Verdict: refund";
  return (
    <CardShell title={title} scope="· your signature decides the fee" kind="verdict" meta={signed ? <Pill accent>Signed</Pill> : <Pill>Signature 2/2</Pill>}>
      <div className="ds-rows">
        <Row k="Seller gets" note={`${card.sellerShareBps / 100}% of the fee`}>
          <TokenValue chainId={paid?.chainId} address={paid?.token}>
            {card.seller.formatted} {testWord(paid?.chainId)}
            {card.seller.token}
          </TokenValue>
        </Row>
        <Row k="You get back" note={card.verdict === "refund" && !signed ? "refund: waiting for your signature" : undefined}>
          <TokenValue chainId={paid?.chainId} address={paid?.token}>
            {card.buyer.formatted} {testWord(paid?.chainId)}
            {card.buyer.token}
          </TokenValue>
        </Row>
        <Row k="Promise">{card.why?.promise ?? "—"}</Row>
        <Row k="Route">{card.why?.bestExecution ?? "—"}</Row>
        <Row k="Signer">
          <span className="ds-mono">{short(card.signer)}</span>
        </Row>
      </div>
      <Badges badges={card.badges} />
      <CheckBox
        check={check}
        okTitle="Verdict follows the comparison"
        items="· kind · share · promise · TCA"
        detail={[
          ["Reason", card.reason],
          ["Digest", card.digest],
          ["Domain", `${String(card.typedData.domain.name)} v${String(card.typedData.domain.version)}`],
          ["Promise hash", String(card.typedData.message.promiseHash)],
        ]}
      />
      {signed ? (
        <p className="ds-footline" role="status">
          You signed this verdict{state.signature ? ` · ${short(state.signature, 10, 6)}` : ""}.
        </p>
      ) : (
        <div className="ds-actions" data-row="actions">
          {!ctx.account ? (
            <button type="button" className="ds-btn is-lg is-primary" data-action="prerequisite" onClick={ctx.openWallet}>
              Connect wallet
            </button>
          ) : (
            <button type="button" className="ds-btn is-lg is-primary" data-action="sign" disabled={!check.ok || wrongWallet || state.kind === "signing" || ctx.chatBusy} onClick={() => void onSign()}>
              {state.kind === "signing" ? "Waiting for your wallet…" : "Sign verdict"}
            </button>
          )}
        </div>
      )}
      {rejected && state.kind !== "signing" && (
        <p className="ds-footline hsk-error" role="alert">
          That signature was not accepted. Sign again from the wallet that paid ({short(card.signer)}).
        </p>
      )}
      {wrongWallet && !signed && <p className="ds-footline hsk-error">Switch to the wallet that paid ({short(card.signer)}).</p>}
      {state.kind === "error" && (
        <p className="ds-footline hsk-error" role="alert">
          {state.message}
        </p>
      )}
    </CardShell>
  );
}

type TxSim = { kind: "idle" | "pending" | "passed" | "failed"; reason?: string };

type RecordButton = { kind: "connect" | "switch" | "send" | "recheck" | "receipt"; label: string; disabled: boolean };

/** Which button a transaction step (the record, the settlement) shows. Exported for tests. */
export function recordButton(s: {
  hasAccount: boolean;
  checkOk: boolean;
  sim: TxSim["kind"];
  onChain: boolean;
  sending: boolean;
  done: boolean;
  /** Sent, but its receipt was not read in time: only reading the receipt again is offered, never sending again. */
  unconfirmed?: boolean;
  chainName?: string;
  sendLabel?: string;
}): RecordButton {
  if (s.unconfirmed) return { kind: "receipt", label: "Check receipt again", disabled: false };
  if (!s.hasAccount) return { kind: "connect", label: "Connect wallet", disabled: false };
  if (s.checkOk && s.sim === "failed" && !s.sending) return { kind: "recheck", label: "Check again", disabled: false };
  if (s.checkOk && s.sim === "passed" && !s.onChain) return { kind: "switch", label: `Switch to ${s.chainName ?? "HashKey Chain"}`, disabled: false };
  const enabled = s.checkOk && s.sim === "passed" && s.onChain && !s.sending && !s.done;
  return { kind: "send", label: s.sim === "pending" ? "Simulating…" : (s.sendLabel ?? "Send record"), disabled: !enabled };
}

const ZERO_HASH = /^0x0{64}$/i;

/** What sending the record costs and leaves behind, shown under the button. Exported for tests. */
export function recordNote(card: SettleCard): string {
  const base = "Costs HashKey Chain gas from your wallet; the contract records once per order and buyer.";
  return ZERO_HASH.test(card.record.settlementTx ?? "")
    ? `${base} HSP is simulated, so a zero settlement hash is written on mainnet with it.`
    : base;
}

/** What sending the settlement does, from the verdict the person signed. Exported for tests. */
export function settleNote(card: SettleCard, verdict: VerdictCard | undefined): string {
  const test = testWord(card.settle.chain.id);
  const split = verdict ? `Pays ${verdict.seller.formatted} ${test}${verdict.seller.token} to the seller and ${verdict.buyer.formatted} ${test}${verdict.buyer.token} back to you, as your verdict says. ` : "";
  return `${split}Costs ${card.settle.chain.name} gas from your wallet; an order settles once.`;
}

type SenderWords = { name: "record" | "settle"; noun: string; sendLabel: string; sending: string; done: string };
const RECORD_WORDS: SenderWords = { name: "record", noun: "record", sendLabel: "Send record", sending: "Recording…", done: "Recorded on HashKey Chain · " };
const SETTLE_WORDS: SenderWords = { name: "settle", noun: "settlement", sendLabel: "Send settlement", sending: "Settling…", done: "Settled · " };

/**
 * Sends one transaction the tools built, the verdict's settlement or its record, from the person's wallet. The button
 * turns on only when the card's own check passes and an eth_call of exactly that transaction from that wallet succeeds;
 * it simulates again right before sending. Once sent, only its receipt is read again: it is never sent twice from here.
 */
function TxSender({ tx, chainId, check, note, words, ctx, onDone }: { tx: TxRequest; chainId: number; check: Check; note: string; words: SenderWords; ctx: CardContext; onDone: (hash: Hex) => void }) {
  const connection = useConnection();
  const switchChain = useSwitchChain();
  const wallet = useSendTransaction();
  const chain = labChain(chainId);
  const client = usePublicClient({ chainId: chain?.id });
  const [sim, setSim] = useState<TxSim>({ kind: "idle" });
  const [send, setSend] = useState<TxSend>({ kind: "idle" });
  // The latest state at once, for a second press before the next draw.
  const sendRef = useRef<TxSend>(send);

  const simulate = useCallback(async (): Promise<boolean> => {
    if (!client || !chain || !ctx.account) return false;
    try {
      await client.call({ account: ctx.account, to: tx.to, data: tx.data, value: 0n });
      return true;
    } catch (e) {
      setSim({ kind: "failed", reason: e instanceof Error ? e.message.split("\n")[0] : "reverted" });
      return false;
    }
  }, [client, chain, tx, ctx.account]);

  // Simulated once, when the card's own check passes; the result decides whether the button turns on.
  const started = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!check.ok || started.current || !client || !chain) return;
    started.current = true;
    void Promise.resolve().then(async () => {
      if (!mounted.current) return;
      setSim({ kind: "pending" });
      const ok = await simulate();
      if (mounted.current && ok) setSim({ kind: "passed" });
    });
  }, [check.ok, client, chain, simulate]);

  const target = sendTarget(tx, chainId, LAB_CHAINS.map((c) => c.id), ctx.account, words.noun, check.ok);
  const io: SendIo = {
    get: () => sendRef.current,
    set: (next) => {
      sendRef.current = next;
      setSend(next);
    },
    simulate,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ...chainIo(client, (t) => wallet.mutateAsync(t as Parameters<typeof wallet.mutateAsync>[0])),
    done: onDone,
  };
  const onSend = () => sendOnce(io, target);

  const recheck = async () => {
    setSim({ kind: "pending" });
    if (await simulate()) setSim({ kind: "passed" });
  };
  const hash = "hash" in send ? send.hash : undefined;
  const btn = recordButton({
    hasAccount: Boolean(ctx.account),
    checkOk: check.ok,
    sim: sim.kind,
    onChain: connection.chainId === chainId,
    sending: send.kind === "sending",
    done: send.kind === "done",
    unconfirmed: send.kind === "unconfirmed",
    chainName: chain?.id === HASHKEY_CHAIN_ID ? "HashKey Chain" : chain?.name,
    sendLabel: words.sendLabel,
  });
  const onClick =
    btn.kind === "receipt"
      ? () => void readReceiptAgain(io, target)
      : btn.kind === "connect"
        ? ctx.openWallet
        : btn.kind === "switch"
          ? () => chain && switchChain.mutate({ chainId: chain.id })
          : btn.kind === "recheck"
            ? () => void recheck()
            : () => void onSend();
  return (
    <>
      {send.kind !== "done" && (
        <div className="ds-actions" data-row="actions">
          <button
            type="button"
            className="ds-btn is-lg is-primary"
            data-action={btn.kind === "send" ? `send-${words.name}` : btn.kind === "recheck" ? `recheck-${words.name}` : btn.kind === "receipt" ? `${words.name}-receipt` : "prerequisite"}
            disabled={btn.disabled || (btn.kind === "switch" && switchChain.isPending)}
            onClick={onClick}
          >
            {btn.kind === "send" && send.kind === "sending" ? words.sending : btn.label}
          </button>
        </div>
      )}
      {send.kind !== "done" && <p className="ds-footline">{note}</p>}
      {!check.ok && <p className="ds-footline hsk-error">{check.problems.join(" ")}</p>}
      {!chain && <p className="ds-footline hsk-error">This page cannot switch your wallet to chain {chainId}.</p>}
      {sim.kind === "failed" && <p className="ds-footline hsk-error">The {words.noun} did not pass its simulation: {sim.reason}</p>}
      {"message" in send && (
        <p className="ds-footline hsk-error" role="alert">
          {send.message}
        </p>
      )}
      {hash && (
        <p className="ds-footline" role="status">
          {send.kind === "done" ? words.done : "Sent · "}
          <a className="ds-mono" href={explorerTx(chainId, hash) ?? undefined} target="_blank" rel="noreferrer">
            {short(hash, 10, 6)}
          </a>
        </p>
      )}
    </>
  );
}

type AskRecord = { kind: "idle" } | { kind: "asking"; tx: Hex } | { kind: "asked" } | { kind: "waiting"; tx: Hex; message: string };

export function SettleView({ card: given, ctx }: { card: SettleCard; ctx: CardContext }) {
  // The chat's answer, or a later one where the settlement network could not be read then.
  const [reread, setReread] = useState<SettleCard | null>(null);
  const [again, setAgain] = useState<{ asking: boolean; message: string | null }>({ asking: false, message: null });
  const first = reread ?? given;
  // After the settlement the tools are asked once more, with its transaction: their answer brings the record. Nothing
  // else of the first answer changes.
  const [record, setRecord] = useState<SettleCard["record"] | null>(null);
  const [ask, setAsk] = useState<AskRecord>({ kind: "idle" });
  const card: SettleCard = record ? { ...first, record } : first;
  const check = checkSettle(card, ctx.verdict);
  const settle = checkSettleTx(first, ctx.verdict, ctx.payment, ctx.account);
  const askTools = (args: Record<string, unknown>) => cardAction("settle_and_record", { ...args, state: ctx.state });

  const askRecord = async (tx: Hex) => {
    setAsk({ kind: "asking", tx });
    const r = await askForRecord(askTools, first, ctx.verdict, ctx.payment, ctx.account, tx);
    if (r.record) setRecord(r.record);
    setAsk(r.message === null ? { kind: "asked" } : { kind: "waiting", tx, message: r.message });
  };
  const askAgain = async () => {
    if (!ctx.verdictSig || again.asking) return;
    setAgain({ asking: true, message: null });
    const r = await askSettlementAgain(askTools, first, ctx.verdict, ctx.payment, ctx.account, ctx.verdictSig);
    if (r.card) setReread(r.card);
    setAgain({ asking: false, message: r.message });
  };

  return (
    <CardShell title="Settle and record" scope="· HashKey Chain 177" kind="settle_and_record" meta={<Pill accent={card.signer.verified}>{card.signer.verified ? "Signature verified" : "Not verified"}</Pill>}>
      <div className="ds-rows">
        <Row k="Settle" note={<NetworkName chainId={card.settle.chain.id} name={card.settle.chain.name} />}>
          {ask.kind === "idle" ? SETTLE_TEXT[card.settle.status] : "Settled"}
        </Row>
        <Row k="Record" note={<NetworkName chainId={card.record.chain.id} name={card.record.chain.name} />}>
          {SETTLE_TEXT[card.record.status]}
        </Row>
        {card.record.escrow && (
          <Row k="Contract">
            <a className="ds-mono" href={`${HSK_EXPLORER}/address/${card.record.escrow}`} target="_blank" rel="noreferrer">
              {short(card.record.escrow)}
            </a>
          </Row>
        )}
        <Row k="Network">{card.record.settlementNetwork}</Row>
      </div>
      <Badges badges={card.badges} />
      <CheckBox
        check={check}
        okTitle="Verdict signature recovers to the payer"
        detail={[
          ["Signer", card.signer.address],
          ["Settlement tx", card.record.settlementTx ?? "none yet"],
          ["Record tx", card.record.tx ? `${card.record.tx.to} · ${card.record.tx.data.slice(0, 10)}…` : "none yet"],
        ]}
      />
      {canAskAgain(first, ctx.verdictSig, ask.kind !== "idle") && (
        <div className="ds-actions" data-row="actions">
          <button type="button" className="ds-btn is-lg is-primary" data-action="ask-settlement" disabled={again.asking} onClick={() => void askAgain()}>
            {again.asking ? "Reading…" : "Check again"}
          </button>
        </div>
      )}
      {again.message && (
        <p className="ds-footline hsk-error" role="alert">
          {again.message}
        </p>
      )}
      {first.settle.tx && canSettle(first, check.ok) && (
        <TxSender
          tx={first.settle.tx}
          chainId={first.settle.chain.id}
          check={settle.check}
          note={settleNote(first, ctx.verdict)}
          words={SETTLE_WORDS}
          ctx={ctx}
          onDone={(hash) => {
            ctx.confirmed?.({ kind: "settle", chainId: first.settle.chain.id, hash });
            void askRecord(hash);
          }}
        />
      )}
      {ask.kind === "asking" && <p className="ds-footline" role="status">Reading the settlement for the record…</p>}
      {ask.kind === "waiting" && (
        <>
          <p className="ds-footline hsk-error" role="alert">
            {ask.message}
          </p>
          <div className="ds-actions" data-row="actions">
            <button type="button" className="ds-btn is-lg is-primary" data-action="ask-record" onClick={() => void askRecord(ask.tx)}>
              Check the settlement again
            </button>
          </div>
        </>
      )}
      {card.record.status === "ready" && card.record.tx && check.ok && (
        <TxSender
          tx={card.record.tx}
          chainId={HASHKEY_CHAIN_ID}
          check={checkRecord(card, ctx.verdict, ctx.account)}
          note={recordNote(card)}
          words={RECORD_WORDS}
          ctx={ctx}
          onDone={(hash) => ctx.confirmed?.({ kind: "record", chainId: HASHKEY_CHAIN_ID, hash })}
        />
      )}
    </CardShell>
  );
}

type SendState = { kind: "idle" | "sending" | "unconfirmed" | "done" | "error"; message?: string; hashes: Hex[] };

/** What replaces the swap's sign button. A sent step without a receipt blocks signing until its receipt is read. Exported for tests. */
export function swapPrerequisite(s: { hasAccount: boolean; onBase: boolean; passed: boolean; unconfirmed: boolean }): { kind: "connect" | "receipt" | "switch"; label: string } | null {
  if (s.unconfirmed) return { kind: "receipt", label: "Check receipt again" };
  if (!s.hasAccount) return { kind: "connect", label: "Connect wallet" };
  if (!s.onBase && s.passed) return { kind: "switch", label: "Switch to Base" };
  return null;
}

export function SwapView({ card: first, ctx }: { card: SwapCardValues; ctx: CardContext }) {
  const [card, setCard] = useState(first);
  const [fetchedAt, setFetchedAt] = useState(() => (first.builtAt ? first.builtAt * 1000 : Date.now()));
  const [send, setSend] = useState<SendState>({ kind: "idle", hashes: [] });
  // What was sent, by step (swap-steps.ts): confirmed steps and the one step waiting for its receipt.
  const progressRef = useRef<SwapProgress>(EMPTY_PROGRESS);
  const [progress, setProgressState] = useState<SwapProgress>(EMPTY_PROGRESS);
  const setProgress = (p: SwapProgress) => {
    progressRef.current = p;
    setProgressState(p);
  };
  // What the last receipt read shows the wallet got: the swap's, once the card is finished. Null where it shows none.
  const [got, setGot] = useState<bigint | null>(null);
  const readGot = (hash: Hex, receipt: Parameters<typeof swapReceived>[0]) => setGot(swapReceived(receipt, hash, card.account));
  const connection = useConnection();
  const switchChain = useSwitchChain();
  const sendTx = useSendTransaction();
  const client = usePublicClient({ chainId: 8453 });
  const check: Check = checkSwap(card, ctx.commitment, ctx.account, ctx.comparison);
  const passed = card.simulation.status === "passed" && check.ok;
  const approve = card.steps.find((s) => s.kind === "approve");
  const hashesOf = (p: SwapProgress) => [...p.confirmed.map((c) => c.hash), ...(p.pending ? [p.pending.hash] : [])];
  const UNCONFIRMED = "Sent, not confirmed yet. Check its receipt again; do not sign it twice. If you sped up or cancelled it in your wallet, look there: this card only reads the hash it sent.";

  const onSign = async () => {
    // A finished swap is never signed again; a step waiting for its receipt blocks signing.
    if (!ctx.account || !client || send.kind === "sending" || send.kind === "done" || progressRef.current.pending || isComplete(progressRef.current, card.steps.length)) return;
    const account = ctx.account;
    setSend({ kind: "sending", hashes: hashesOf(progressRef.current) });
    try {
      // A quote older than 30 seconds is built and simulated again before anything is sent.
      let fresh = card;
      if (Date.now() - fetchedAt > 30_000) {
        const answer = (await cardAction("swap_card", { commitmentId: card.commitmentId, account, state: ctx.state })) as unknown as { card: SwapCardValues };
        fresh = { ...answer.card, commitmentId: card.commitmentId };
        setCard(fresh);
        setFetchedAt(fresh.builtAt ? fresh.builtAt * 1000 : Date.now());
      }
      const again = checkSwap(fresh, ctx.commitment, account, ctx.comparison);
      if (!again.ok || fresh.simulation.status !== "passed") throw new Error(again.problems.join(" ") || "The swap no longer passes its simulation.");
      const steps = fresh.steps.map((st) => st.tx);
      const result = await sendSwapSteps(steps, progressRef.current, {
        send: (tx) => sendTx.mutateAsync({ account, chainId: 8453, to: tx.to, data: tx.data, value: BigInt(tx.value) }),
        wait: async (hash) => {
          try {
            const r = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
            readGot(hash, r);
            return r.status === "success" ? "success" : "reverted";
          } catch {
            return "missing";
          }
        },
        onProgress: (p) => {
          setProgress(p);
          setSend({ kind: "sending", hashes: hashesOf(p) });
        },
      });
      const hashes = hashesOf(result.progress);
      if (result.outcome === "done") {
        setSend({ kind: "done", hashes });
        const swapStep = result.progress.confirmed.find((c) => c.step === steps.length - 1);
        if (swapStep) ctx.confirmed?.({ kind: "swap", chainId: 8453, hash: swapStep.hash });
      }
      else if (result.outcome === "unconfirmed") setSend({ kind: "unconfirmed", hashes, message: UNCONFIRMED });
      else setSend({ kind: "error", hashes, message: "A transaction reverted." });
    } catch (e) {
      // The progress (confirmed steps, a pending one) is kept as it was reported; only this attempt failed.
      setSend({ kind: "error", hashes: hashesOf(progressRef.current), message: e instanceof Error && !/reject|denied/i.test(e.message) ? e.message : errorText(e) });
    }
  };

  const checkReceipt = async () => {
    if (!client || !progressRef.current.pending) return;
    const read = await readPendingReceipt(
      progressRef.current,
      card.steps.length,
      async (hash) => {
        try {
          const r = await client.getTransactionReceipt({ hash });
          readGot(hash, r);
          return r.status === "success" ? "success" : "reverted";
        } catch {
          return "missing";
        }
      },
    );
    setProgress(read.progress);
    const hashes = hashesOf(read.progress);
    if (read.outcome === "done") {
      setSend({ kind: "done", hashes });
      const swapStep = read.progress.confirmed.find((c) => c.step === card.steps.length - 1);
      if (swapStep) ctx.confirmed?.({ kind: "swap", chainId: 8453, hash: swapStep.hash });
    }
    else if (read.outcome === "resume") setSend({ kind: "idle", hashes, message: "The approval is confirmed. Sign again to send the swap." });
    else if (read.outcome === "reverted") setSend({ kind: "error", hashes, message: "The transaction reverted." });
    else setSend({ kind: "unconfirmed", hashes, message: `Still not confirmed. ${UNCONFIRMED}` });
  };

  // Logos by what the swap itself names: the token it approves, the token that was promised, the contract it goes to.
  const sendsLogo = approve ? tokenLogo(card.chain.id, approve.tx.to) : null;
  const buy = ctx.commitment?.buy;
  const receivesLogo = buy && card.receives?.token === buy.token ? tokenLogo(card.chain.id, buy.address) : null;
  const receivesMark = receivesLogo && <Logo name={receivesLogo} />;
  const sourceLogo = routeLogo(card.route.vendor, card.steps.find((s) => s.kind === "swap")?.tx.to);
  const onBase = connection.chainId === card.chain.id;
  const gate = swapPrerequisite({ hasAccount: Boolean(ctx.account), onBase, passed, unconfirmed: Boolean(progress.pending) && send.kind !== "sending" });
  return (
    <div className="hsk-swap" data-card="swap_card">
      <SignCard
        title={`${card.sends.token} → ${card.receives?.token ?? "WETH"}`}
        scope={`· ${card.chain.name}`}
        meta={<Pill accent={passed}>{card.which === "bought" ? "From the source you bought" : "From the best other source"}</Pill>}
        sends={{ amount: `-${card.sends.formatted}`, token: card.sends.token, chain: card.chain.name, mark: sendsLogo && <Logo name={sendsLogo} />, chainMark: <Logo name={chainLogo(card.chain.id)} /> }}
        receives={card.receives ? { amount: `+${trimAmount(card.receives.formatted)}`, token: card.receives.token, mark: receivesMark, note: card.minReceives ? `min ${trimAmount(card.minReceives.formatted, 6)}` : undefined } : undefined}
        route={{ label: card.route.name, note: card.route.vendor, mark: sourceLogo && <Logo name={sourceLogo} /> }}
        extraRows={card.badges.length > 0 ? <Badges badges={card.badges} /> : null}
        check={{
          tone: check.ok ? "ok" : "stop",
          title: check.ok ? "Simulation passed for your wallet" : "Card check failed",
          items: check.ok ? "· exact amount · approval for this swap only" : check.problems.join(" "),
          detail: [
            ["Wallet", card.account],
            ...(approve && approve.kind === "approve" ? ([["Approval", `${approve.amount} to ${approve.spender}`]] as const) : []),
            ["Simulation", `${card.simulation.status} at block ${card.simulation.block}` + (card.simulation.reason ? ` · ${card.simulation.reason.untrusted_text}` : "")],
          ],
        }}
        sign={{ simulation: passed ? "passed" : "failed", busy: send.kind === "sending", onSign: () => void onSign() }}
        prerequisite={
          gate?.kind === "receipt"
            ? { label: gate.label, onClick: () => void checkReceipt() }
            : gate?.kind === "connect"
              ? { label: gate.label, onClick: ctx.openWallet }
              : gate?.kind === "switch"
                ? { label: gate.label, onClick: () => switchChain.mutate({ chainId: 8453 }), busy: switchChain.isPending }
                : undefined
        }
        signLabel={send.kind === "sending" ? "Sending…" : "Sign swap"}
        // Finished: the card shows the swap and has no sign button any more.
        outcome={(() => {
          if (!isComplete(progress, card.steps.length)) return undefined;
          const swapHash = progress.confirmed.find((c) => c.step === card.steps.length - 1)!.hash;
          const received = got === null ? null : { amount: `+${trimAmount(formatUnits(got, 18))}`, token: "WETH", mark: <Logo name={tokenLogo(8453, BASE_WETH)} /> };
          return {
            received: received ?? { amount: card.receives ? `+${trimAmount(card.receives.formatted)}` : "—", token: card.receives?.token ?? "WETH", mark: receivesMark, note: "as simulated" },
            expected: !received,
            tx: { hash: swapHash, href: explorerTx(8453, swapHash) ?? "" },
          };
        })()}
        notice={
          send.hashes.length > 0 || send.message || card.stub ? (
            <span>
              {card.stub ? "Stand-in tool: this card shows the shape only. The live tools build and simulate the real swap. " : null}
              {send.message ? `${send.message} ` : null}
              {send.kind === "done" ? "Swap confirmed. " : null}
              {send.hashes.map((h) => (
                <a key={h} className="ds-mono" href={explorerTx(8453, h) ?? undefined} target="_blank" rel="noreferrer">
                  {short(h, 10, 6)}{" "}
                </a>
              ))}
            </span>
          ) : undefined
        }
      />
    </div>
  );
}

