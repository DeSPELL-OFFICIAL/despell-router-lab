"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useConnection } from "wagmi";
import { ChatLanding, PromptList, type LandingPrompt } from "@/components/landing/chat-landing";
import { useWalletPicker } from "@/components/wallet/providers";
import { flowState } from "@/lib/hsk-chat/flow";
import { SLOW_LINE } from "@/lib/hsk-chat/answer";
import { BASE_USDC, BASE_WETH } from "@/lib/hsk-chat/checks";
import { dropStrayToolParts, eventsFromMessages, type HskUIMessage } from "@/lib/hsk-chat/messages";
import { refusalText } from "@/lib/hsk-chat/refusals";
import { statesFromMessages, type HskState } from "@/lib/hsk-chat/state";
import type { AnyCard, ComparisonCard, Hex, OffersCard, PaymentCard, ToolAnswer, VerdictCard } from "@/lib/hsk-chat/types";
import { chainLabel, tokenLogo } from "@/lib/hsk-logos/logos";
import { ComparisonView, explorerTx, OffersView, PaymentView, SettleView, SwapView, UncomparedView, VerdictView, type CardContext, type ConfirmedLineData } from "./cards";
import { Logo, NetworkName } from "./logo";

/*
  The /hsk chat. It opens as a plain chat: one line, the input, a few things to
  type. The model answers and calls the one tool the server opened, or the
  server runs the fixed steps itself (answer.ts), and each tool answer is drawn
  as a card. The cards report the person's two signatures
  back as message metadata. The connected wallet travels in the request body,
  beside the messages, so the model never picks it.
*/

/** A confirmed transaction, as one line in the chat log. Written by the page; never sent to the model. */
export function ConfirmedLine({ line }: { line: ConfirmedLineData }) {
  const what = line.kind === "swap" ? "Swap confirmed on Base" : line.kind === "record" ? "Verdict recorded on HashKey Chain" : "Fee settled";
  const href = explorerTx(line.chainId, line.hash);
  const label = `${line.hash.slice(0, 10)}…${line.hash.slice(-6)}`;
  // Where the transaction is, by its chain id. Not a link: the transaction's is the last one of the line.
  const network = chainLabel(line.chainId);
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
      {network && (
        <>
          {" · "}
          <NetworkName chainId={line.chainId} name={network} />
        </>
      )}
    </p>
  );
}

export type Confirmation = ConfirmedLineData & { after: number };

/** Adds a confirmed line after the last message (`count` messages so far), once per transaction. */
export function placeConfirmation(list: Confirmation[], line: ConfirmedLineData, count: number): Confirmation[] {
  return list.some((c) => c.hash === line.hash) ? list : [...list, { ...line, after: count }];
}

const USDC = <Logo name={tokenLogo(8453, BASE_USDC)} />;

/** Things a person would type. None of them says how a seller will behave; each is something the chat can do now. */
export const HOME_PROMPTS: readonly LandingPrompt[] = [
  { text: "Swap 4 USDC to WETH on Base", mark: "USDC", logo: USDC },
  { text: "Get me the best rate for 10 USDC into WETH on Base", mark: "WETH", logo: <Logo name={tokenLogo(8453, BASE_WETH)} /> },
  { text: "Swap 5 USDC to WETH on Base, and get my fee back if the route falls short", mark: "USDC", logo: USDC },
  { text: "How do you know a route is really the best one?", mark: "?" },
  { text: "Show me what you've done onchain so far", mark: "TX" },
];

/** The two ways on after a refund. Pressing one sends exactly these words, which the server reads as typed ones. */
export const REFUND_PROMPTS: readonly LandingPrompt[] = [
  { text: "Swap on the best route you found", mark: "SWAP" },
  { text: "Try another seller", mark: "NEXT" },
];

/** The person's last words when the model was too slow for them and nothing ran: they can be sent again as they are. */
export function canSendAgain(messages: readonly HskUIMessage[]): string | null {
  const [asked, reply] = messages.slice(-2);
  if (asked?.role !== "user" || reply?.role !== "assistant" || reply.parts.some((p) => p.type.startsWith("tool-"))) return null;
  const text = (m: HskUIMessage) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim();
  return text(reply).endsWith(SLOW_LINE) ? text(asked) || null : null;
}

export function RefundChoice({ moreSellers, disabled, onPick }: { moreSellers: boolean; disabled: boolean; onPick: (text: string) => void }) {
  return <PromptList prompts={moreSellers ? REFUND_PROMPTS : REFUND_PROMPTS.slice(0, 1)} disabled={disabled} onPick={onPick} />;
}

/** The model's words, with the proof page's own path (and nothing else) turned into a link. */
export function proofParts(text: string): Array<string | { proof: true }> {
  const parts: Array<string | { proof: true }> = [];
  let from = 0;
  for (const m of text.matchAll(/(?<![\w./:-])\/hsk\/proof(?![\w/-])/g)) {
    if (m.index > from) parts.push(text.slice(from, m.index));
    parts.push({ proof: true });
    from = m.index + m[0].length;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

type Report = { step: "payment" | "verdict"; commitmentId: string; signature?: Hex; flowId?: string; amountRaw?: string; state?: HskState };

type ToolPart = { type: string; toolCallId: string; state: string; output?: ToolAnswer & { commitmentId?: string }; errorText?: string };

function cardsByCommitment(messages: readonly HskUIMessage[]) {
  const commitments = new Map<string, OffersCard>();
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
      if (card.kind === "seller_offers") commitments.set(id, { ...card, commitmentId: id });
      if (card.kind === "same_block_comparison") comparisons.set(id, card);
      if (card.kind === "verdict") verdicts.set(id, card);
      // The first answer opened the payment; a later hsp_pay for the same promise names the same order.
      if (card.kind === "hsp_payment" && !payments.has(id)) payments.set(id, card);
    }
  }
  return { commitments, comparisons, verdicts, payments };
}

const TOOL_RUNNING: Record<string, string> = {
  seller_offers: "Asking three sellers for their promises…",
  next_seller: "Going on to the next seller…",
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
  const { messages, setMessages, status, error, stop, regenerate } = chat;
  // The wallet goes beside the messages on every request, never through the model.
  const sendMessage = (message: Parameters<typeof chat.sendMessage>[0]) => chat.sendMessage(message, { body: account ? { account } : {} });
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

  const signedVerdicts = useMemo(() => new Set([...reported].filter((r) => r.startsWith("verdict:")).map((r) => r.slice(8))), [reported]);

  // The latest verdict signature reported for each commitment.
  const verdictSigs = useMemo(() => {
    const sigs = new Map<string, Hex>();
    for (const m of messages) if (m.role === "user" && m.metadata?.hsk?.step === "verdict") sigs.set(m.metadata.hsk.commitmentId, m.metadata.hsk.signature as Hex);
    return sigs;
  }, [messages]);

  // The amount each payment card reported as paid.
  const paidRaws = useMemo(() => {
    const raws = new Map<string, string>();
    for (const m of messages) if (m.role === "user" && m.metadata?.hsk?.step === "payment" && m.metadata.hsk.amountRaw) raws.set(m.metadata.hsk.commitmentId, m.metadata.hsk.amountRaw);
    return raws;
  }, [messages]);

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
        void sendMessage({ text: "I paid the route fee on the payment card.", metadata: { hsk: { step: "payment", commitmentId: next.commitmentId, flowId: next.flowId, state: { p: next.state.p }, ...(next.amountRaw ? { amountRaw: next.amountRaw } : {}) } } });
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
  // Follows the conversation to its end as it grows (words, cards, a card's next step), unless the person scrolled up
  // or opened a card's details. At the end nothing lies under the input.
  const follow = useRef(true);
  const started = messages.length > 0;
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const end = () => document.documentElement.scrollHeight - window.innerHeight;
    // Read from the person's own input, never from the scroll position: cards shrink and grow between two scroll
    // events, and the position alone cannot tell that from a person moving up.
    const onScroll = () => {
      if (end() - window.scrollY < 8) follow.current = true;
    };
    const leave = (e: Event) => {
      const up =
        e instanceof WheelEvent ? e.deltaY < 0 : e instanceof KeyboardEvent ? ["PageUp", "ArrowUp", "Home"].includes(e.key) : e.type === "touchmove" || e.target === document.documentElement;
      if (up) follow.current = false;
    };
    const inputs = ["wheel", "touchmove", "keydown", "pointerdown"] as const;
    const grown = new ResizeObserver(() => {
      if (follow.current) window.scrollTo({ top: end() });
    });
    grown.observe(list);
    window.addEventListener("scroll", onScroll, { passive: true });
    for (const t of inputs) window.addEventListener(t, leave, { passive: true });
    return () => {
      grown.disconnect();
      window.removeEventListener("scroll", onScroll);
      for (const t of inputs) window.removeEventListener(t, leave);
    };
  }, [started]);
  useEffect(() => {
    if (!busy) return;
    follow.current = true;
    window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [busy]);

  const newChat = () => {
    if (busy) return;
    outbox.current = [];
    setConfirmations([]);
    setMessages([]);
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
    verdictSig: commitmentId ? verdictSigs.get(commitmentId) : undefined,
    paidRaw: commitmentId ? paidRaws.get(commitmentId) : undefined,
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
  const again = canSendAgain(messages);

  const composer = (
    <form className="hsk-composer" onSubmit={onSubmit}>
      <label className="lab-sr-only" htmlFor="hsk-input">
        Message
      </label>
      <input
        id="hsk-input"
        className="hsk-input"
        value={input}
        onChange={(e) => setInput(e.target.value)}
        placeholder={closed ? "LLM not configured" : "Ask DeSpell…"}
        maxLength={400}
        disabled={closed}
        autoComplete="off"
      />
      {busy ? (
        <button type="button" className="hsk-send is-stop" aria-label="Stop" onClick={() => void stop()}>
          ■
        </button>
      ) : (
        <button type="submit" className="hsk-send" aria-label="Send" disabled={closed || !input.trim()}>
          ↑
        </button>
      )}
    </form>
  );

  if (messages.length === 0) {
    return (
      <ChatLanding hero="What do you want to do onchain?" prompts={HOME_PROMPTS} disabled={closed || busy} onPick={(text) => void sendMessage({ text })}>
        {composer}
      </ChatLanding>
    );
  }

  return (
    <section className="hsk-chat" aria-label="Chat">
      <div className="hsk-bar">
        <button type="button" className="ds-btn" onClick={newChat} disabled={busy}>
          New chat
        </button>
      </div>
      <div
        className="hsk-log"
        ref={listRef}
        aria-live="polite"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("summary, [aria-expanded]")) follow.current = false;
        }}
      >
        {messages.map((m, mi) => (
          <Fragment key={m.id}>
          <div className={`hsk-msg is-${m.role}`} data-role={m.role}>
            {m.parts.map((p, i) => {
              if (p.type === "text") {
                return p.text.trim() ? (
                  <p key={i} className="hsk-bubble">
                    {m.role === "assistant" ? proofParts(p.text.trim()).map((t, j) => (typeof t === "string" ? t : <a key={j} href="/hsk/proof">/hsk/proof</a>)) : p.text}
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
              if (!out.ok && out.uncompared) {
                const u = out.uncompared;
                // The answer names no commitment: it is the one whose promise hash it opens.
                const commitment = [...known.commitments.values()].find((c) => c.promiseHash === u.promiseHash);
                return <UncomparedView key={part.toolCallId} card={u} message={refusalText(name, out)} commitment={commitment} />;
              }
              if (!out.ok) {
                return (
                  <p key={part.toolCallId} className="hsk-tool-line hsk-error" data-error={out.error}>
                    {refusalText(name, out)}
                  </p>
                );
              }
              const id = out.commitmentId;
              const card = out.card as AnyCard;
              const key = part.toolCallId;
              switch (card.kind) {
                case "seller_offers":
                  return <OffersView key={key} card={{ ...card, commitmentId: id }} signed={signedVerdicts} />;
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
        {flow.choose && !busy && (
          <RefundChoice moreSellers={Boolean(flow.commitmentId && known.commitments.get(flow.commitmentId)?.offers.some((o) => o.status === "open"))} disabled={closed} onPick={(text) => void sendMessage({ text })} />
        )}
        {again && !busy && <PromptList prompts={[{ text: again, mark: "AGAIN" }]} disabled={closed} onPick={() => void regenerate({ body: account ? { account } : {} })} />}
        {status === "submitted" && <p className="hsk-tool-line" role="status">Thinking…</p>}
        {error && (
          <p className="hsk-tool-line hsk-error" role="alert">
            {chatError(error)}
          </p>
        )}
      </div>

      {composer}
      <p className="hsk-foot">
        {modelLabel ?? "LLM not configured"}
        {toolsLabel ? ` · ${toolsLabel}` : ""} · The model talks and takes your request; after you sign a verdict the server runs the fixed steps. Every number on a card comes from the tools, and nothing moves until you sign.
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
