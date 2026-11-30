"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useConnection } from "wagmi";
import { useWalletPicker } from "@/components/wallet/providers";
import { flowState, type Stage } from "@/lib/hsk-chat/flow";
import { dropStrayToolParts, eventsFromMessages, type HskUIMessage } from "@/lib/hsk-chat/messages";
import { statesFromMessages, type HskState } from "@/lib/hsk-chat/state";
import type { AnyCard, CommitmentCard, ComparisonCard, Hex, PaymentCard, Scene, ToolAnswer, VerdictCard } from "@/lib/hsk-chat/types";
import { CommitmentView, ComparisonView, explorerTx, PaymentView, SettleView, SwapView, VerdictView, type CardContext, type ConfirmedLineData } from "./cards";

/*
  The /hsk chat. The person types (or picks a seller with a chip), the model
  answers and calls the one tool the server opened, and each tool answer is
  drawn as a card. The cards report the person's two signatures back as
  message metadata. The scene chip and the connected wallet travel in the
  request body, beside the messages, so the model never picks them.
*/

/** A confirmed transaction, as one line in the chat log. Written by the page; never sent to the model. */
export function ConfirmedLine({ line }: { line: ConfirmedLineData }) {
  const what = line.kind === "swap" ? "Swap confirmed on Base" : "Verdict recorded on HashKey Chain";
  const href = explorerTx(line.chainId, line.hash);
  const label = `${line.hash.slice(0, 10)}…${line.hash.slice(-6)}`;
  return (
    <p className="hsk-tool-line hsk-confirmed" role="status" data-confirmed={line.kind}>
      ✓ {what} ·{" "}
      {href ? (
        <a className="ds-mono" href={href} target="_blank" rel="noreferrer">
          {label}
        </a>
      ) : (
        <span className="ds-mono">{label}</span>
      )}
    </p>
  );
}

export type Confirmation = ConfirmedLineData & { after: number };

/** Adds a confirmed line after the last message (`count` messages so far), once per transaction. */
export function placeConfirmation(list: Confirmation[], line: ConfirmedLineData, count: number): Confirmation[] {
  return list.some((c) => c.hash === line.hash) ? list : [...list, { ...line, after: count }];
}

export const SCENE_CHIPS: ReadonlyArray<{ scene: Scene; label: string; hint: string }> = [
  { scene: "good", label: "Honest router", hint: "sells the best route it measured" },
  { scene: "partial", label: "Slightly bad router", hint: "sells a route a few bps worse" },
  { scene: "bad", label: "Bad router", hint: "sells its worst route as the best" },
];

// 4 USDC: the recorded demo swaps from a real wallet, and one transaction stays under $5 with gas.
export const STARTER = "Buy WETH with 4 USDC on Base, under a best-execution promise.";

const STEPS: ReadonlyArray<{ label: string; stages: Stage[] }> = [
  { label: "Promise", stages: ["committed"] },
  { label: "Pay", stages: ["awaiting_payment"] },
  { label: "Check", stages: ["paid", "compared"] },
  { label: "Verdict", stages: ["awaiting_verdict_signature"] },
  { label: "Settle", stages: ["verdict_signed", "settled"] },
  { label: "Swap", stages: ["done"] },
];

type Report = { step: "payment" | "verdict"; commitmentId: string; signature?: Hex; flowId?: string; state?: HskState };

type ToolPart = { type: string; toolCallId: string; state: string; output?: ToolAnswer & { commitmentId?: string }; errorText?: string };

function cardsByCommitment(messages: readonly HskUIMessage[]) {
  const commitments = new Map<string, CommitmentCard>();
  const comparisons = new Map<string, ComparisonCard>();
  const verdicts = new Map<string, VerdictCard>();
  const payments = new Map<string, PaymentCard>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const p of m.parts) {
      const part = p as unknown as ToolPart;
      if (!part.type.startsWith("tool-") || part.state !== "output-available" || !part.output?.ok) continue;
      const id = part.output.commitmentId;
      const card = part.output.card as AnyCard;
      if (!id) continue;
      if (card.kind === "seller_commitment") commitments.set(id, { ...card, commitmentId: id });
      if (card.kind === "same_block_comparison") comparisons.set(id, card);
      if (card.kind === "verdict") verdicts.set(id, card);
      // The first answer opened the payment; a later hsp_pay for the same promise names the same order.
      if (card.kind === "hsp_payment" && !payments.has(id)) payments.set(id, card);
    }
  }
  return { commitments, comparisons, verdicts, payments };
}

const TOOL_RUNNING: Record<string, string> = {
  seller_commitment: "Asking the seller router for a promise…",
  hsp_pay: "Opening the HSP payment…",
  verify_best_execution: "Simulating every route at the promise's block…",
  verdict: "Working out the verdict…",
  settle_and_record: "Checking your signature…",
  swap_card: "Building the swap for your wallet…",
};

export function HskChat({ modelLabel, toolsLabel }: { modelLabel: string | null; toolsLabel: string | null }) {
  const connection = useConnection();
  const account = connection.address as Hex | undefined;
  const { setOpen } = useWalletPicker();
  const [scene, setScene] = useState<Scene>("good");
  const [input, setInput] = useState("");
  const [transport] = useState(
    () =>
      new DefaultChatTransport<HskUIMessage>({
        api: "/api/hsk/chat",
        // A call the model made to a tool that does not exist is not sent back (the server drops it too).
        prepareSendMessagesRequest: ({ messages, body }) => ({ body: { ...body, messages: dropStrayToolParts(messages) } }),
      }),
  );
  const chat = useChat<HskUIMessage>({ transport });
  const { messages, setMessages, status, error, stop } = chat;
  // The scene chip and the wallet go beside the messages on every request, never through the model.
  const sendMessage = (message: Parameters<typeof chat.sendMessage>[0], sceneNow: Scene = scene) =>
    chat.sendMessage(message, { body: { scene: sceneNow, ...(account ? { account } : {}) } });
  const busy = status === "submitted" || status === "streaming";

  const flow = useMemo(() => flowState(eventsFromMessages(messages)), [messages]);
  const known = useMemo(() => cardsByCommitment(messages), [messages]);
  const states = useMemo(() => statesFromMessages(messages), [messages]);
  const reported = useMemo(() => {
    const set = new Set<string>();
    for (const m of messages) if (m.role === "user" && m.metadata?.hsk) set.add(`${m.metadata.hsk.step}:${m.metadata.hsk.commitmentId}`);
    // A verdict signature the tools refused is not reported any more: the card can be signed again.
    if (flow.stage === "awaiting_verdict_signature" && flow.rejectedSig && flow.commitmentId) set.delete(`verdict:${flow.commitmentId}`);
    return set;
  }, [messages, flow]);

  // Card reports wait until the chat is idle, and only the current commitment's reports are sent:
  // a card from a conversation that was reset, or an old promise, cannot start a model turn.
  const outbox = useRef<Report[]>([]);
  const [queued, setQueued] = useState(0);
  useEffect(() => {
    if (busy) return;
    // Send the first report that still applies; drop stale ones on the way. The next one waits for the chat to be idle again.
    for (let next = outbox.current.shift(); next; next = outbox.current.shift()) {
      if (next.commitmentId !== flow.commitmentId || reported.has(`${next.step}:${next.commitmentId}`)) continue;
      if (next.step === "payment" && next.flowId && next.state?.p) {
        // Only the payment slot: the server has the rest from the conversation.
        void sendMessage({ text: "I paid the route fee on the payment card.", metadata: { hsk: { step: "payment", commitmentId: next.commitmentId, flowId: next.flowId, state: { p: next.state.p } } } });
        return;
      }
      if (next.step === "verdict" && next.signature) {
        void sendMessage({ text: "I signed the verdict.", metadata: { hsk: { step: "verdict", commitmentId: next.commitmentId, signature: next.signature } } });
        return;
      }
    }
    // sendMessage changes every render; the queue, the chat state and the flow drive this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, queued, flow.commitmentId, reported]);

  // Confirmed transactions, each shown after the message that was last when it confirmed. Local to the page.
  const [confirmations, setConfirmations] = useState<Confirmation[]>([]);
  // The card that confirms may hold an older render's callback; the line goes after the latest message count.
  const messageCount = useRef(0);
  useEffect(() => {
    messageCount.current = messages.length;
  }, [messages.length]);

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [messages.length, status]);

  const start = (next: Scene) => {
    if (busy) return;
    setScene(next);
    outbox.current = [];
    setConfirmations([]);
    setMessages([]);
    void sendMessage({ text: STARTER }, next);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    void sendMessage({ text });
  };

  const ctxFor = (commitmentId: string | undefined, step?: "payment" | "verdict"): CardContext => ({
    account,
    commitment: commitmentId ? known.commitments.get(commitmentId) : undefined,
    comparison: commitmentId ? known.comparisons.get(commitmentId) : undefined,
    verdict: commitmentId ? known.verdicts.get(commitmentId) : undefined,
    payment: commitmentId ? known.payments.get(commitmentId) : undefined,
    state: commitmentId ? states.get(commitmentId) : undefined,
    confirmed: (line) => setConfirmations((cs) => placeConfirmation(cs, line, messageCount.current)),
    reported: Boolean(step && commitmentId && reported.has(`${step}:${commitmentId}`)),
    rejectedSig: commitmentId && commitmentId === flow.commitmentId ? flow.rejectedSig : null,
    chatBusy: busy,
    openWallet: () => setOpen(true),
    report: (proof) => {
      if (!commitmentId || !step) return;
      outbox.current.push({ step, commitmentId, ...proof });
      setQueued((n) => n + 1);
    },
  });

  const closed = modelLabel === null;
  const current = STEPS.findIndex((s) => s.stages.includes(flow.stage));

  return (
    <section className="hsk-chat" aria-label="Chat with the buying agent">
      <div className="hsk-chips" role="group" aria-label="Pick the seller router">
        {SCENE_CHIPS.map((c) => (
          <button key={c.scene} type="button" className="lab-intent hsk-chip" aria-pressed={messages.length > 0 && scene === c.scene} disabled={closed || busy} onClick={() => start(c.scene)} title={c.hint}>
            {c.label}
          </button>
        ))}
      </div>

      <ol className="hsk-rail" aria-label="Progress">
        {STEPS.map((s, i) => (
          <li key={s.label} data-state={current < 0 ? "todo" : i < current ? "done" : i === current ? "now" : "todo"}>
            {s.label}
          </li>
        ))}
      </ol>

      <div className="hsk-log" ref={listRef} aria-live="polite">
        {messages.length === 0 && (
          <p className="hsk-empty">
            {closed
              ? "LLM not configured. The chat is closed on this deployment."
              : `Pick a seller router above, or type a request. For example: "${STARTER}"`}
          </p>
        )}
        {messages.map((m, mi) => (
          <Fragment key={m.id}>
          <div className={`hsk-msg is-${m.role}`} data-role={m.role}>
            {m.parts.map((p, i) => {
              if (p.type === "text") {
                return p.text ? (
                  <p key={i} className="hsk-bubble">
                    {p.text}
                  </p>
                ) : null;
              }
              if (!p.type.startsWith("tool-")) return null;
              const part = p as unknown as ToolPart;
              const name = part.type.slice(5);
              if (part.state === "output-error") {
                return (
                  <p key={part.toolCallId} className="hsk-tool-line hsk-error">
                    {name} failed.
                  </p>
                );
              }
              if (part.state !== "output-available" || !part.output) {
                return (
                  <p key={part.toolCallId} className="hsk-tool-line" role="status">
                    {TOOL_RUNNING[name] ?? "Working…"}
                  </p>
                );
              }
              const out = part.output;
              if (!out.ok) {
                return (
                  <p key={part.toolCallId} className="hsk-tool-line hsk-error" data-error={out.error}>
                    {out.message}
                  </p>
                );
              }
              const id = out.commitmentId;
              const card = out.card as AnyCard;
              const key = part.toolCallId;
              switch (card.kind) {
                case "seller_commitment":
                  return <CommitmentView key={key} card={{ ...card, commitmentId: id }} />;
                case "hsp_payment":
                  return <PaymentView key={key} card={card} ctx={ctxFor(id, "payment")} />;
                case "same_block_comparison":
                  return <ComparisonView key={key} card={card} ctx={ctxFor(id)} />;
                case "verdict":
                  return <VerdictView key={key} card={card} ctx={ctxFor(id, "verdict")} />;
                case "settle_and_record":
                  return <SettleView key={key} card={card} ctx={ctxFor(id)} />;
                case "swap_card":
                  return <SwapView key={key} card={{ ...card, commitmentId: id }} ctx={ctxFor(id)} />;
                default:
                  return null;
              }
            })}
          </div>
            {confirmations.filter((c) => c.after === mi + 1).map((c) => (
              <ConfirmedLine key={c.hash} line={c} />
            ))}
          </Fragment>
        ))}
        {status === "submitted" && <p className="hsk-tool-line" role="status">Thinking…</p>}
        {error && (
          <p className="hsk-tool-line hsk-error" role="alert">
            {chatError(error)}
          </p>
        )}
      </div>

      <form className="hsk-composer" onSubmit={onSubmit}>
        <label className="lab-sr-only" htmlFor="hsk-input">
          Message
        </label>
        <input
          id="hsk-input"
          className="hsk-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={closed ? "LLM not configured" : "Ask the buying agent…"}
          maxLength={400}
          disabled={closed}
          autoComplete="off"
        />
        {busy ? (
          <button type="button" className="ds-btn is-lg is-secondary" onClick={() => void stop()}>
            Stop
          </button>
        ) : (
          <button type="submit" className="ds-btn is-lg is-primary" disabled={closed || !input.trim()}>
            Send
          </button>
        )}
      </form>
      <p className="hsk-foot">
        {modelLabel ?? "LLM not configured"}
        {toolsLabel ? ` · ${toolsLabel}` : ""} · The model only talks and picks the next step; every number on a card comes from the tools, and nothing moves until you sign.
      </p>
    </section>
  );
}

function chatError(error: Error): string {
  try {
    const parsed = JSON.parse(error.message) as { message?: string };
    if (parsed.message) return parsed.message;
  } catch {
    // not JSON
  }
  return "The chat did not answer. Try again in a moment.";
}
