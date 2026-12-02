"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import type { Hex } from "viem";
import { PromptList, type LandingPrompt } from "@/components/landing/chat-landing";
import { useLive } from "@/components/reactive/live";
import { OwnerPanel } from "@/components/reactive/owner-panel";
import panel from "@/components/reactive/reactive.module.css";
import { SwapPanel } from "@/components/reactive/swap-panel";
import { REHEARSAL } from "@/lib/reactive/deployment";
import type { RunOutcome } from "@/lib/reactive/run";
import type { ReactiveUIMessage } from "@/lib/reactive-chat/server";
import type { Card, ToolName } from "@/lib/reactive-chat/tools";
import { BUTTONS_PATH } from "./buttons-link";
import { generalLine } from "./general-line";
import { PoolSummary } from "./pool-summary";
import styles from "./reactive-chat.module.css";

/*
  The /reactive chat. The person types; the server's model reads the chain
  through its tools and answers, and the answer carries what the tools read
  (shown under it) and, for a swap or the owner's path, a card. The card is
  the button page's own panel: it builds, checks and signs every transaction,
  in the person's wallet, and the amount the person named is changed inside
  it. Before the first message, one card shows the pools as the chain has
  them (no model). An answer the tools read is written by the server
  from what they read; one that read nothing is marked so. The newest card is the live one; an earlier one
  makes way for it. The connected wallet and the newest transaction a card
  sent go beside the messages, never through the model.
*/

const PROMPTS: readonly LandingPrompt[] = [
  { text: "Swap 1 USDC to ETH", mark: "SWAP" },
  { text: "Open my pool", mark: "POOL" },
  { text: "Why is this pool blocked?", mark: "WHY" },
  { text: "Why was my last swap cancelled?", mark: "WHY" },
];

const TOOL_LABEL: Record<ToolName, string> = {
  pools: "Pools read",
  swap_card: "Quote read",
  my_pool: "Your pool read",
  why_pool: "Pool's mark read",
  why_tx: "Transaction replayed",
};

type ChatState = { open: boolean; scripted: boolean } | null;

/** The server's words for a failed message, and the seconds to wait when there were too many. */
function chatError(error: Error): { message: string; retryAfter: number | null } {
  try {
    const parsed = JSON.parse(error.message) as { message?: string; retryAfter?: unknown };
    const retryAfter = typeof parsed.retryAfter === "number" && parsed.retryAfter > 0 ? parsed.retryAfter : null;
    if (parsed.message) return { message: parsed.message, retryAfter };
  } catch {
    // not JSON
  }
  return { message: "The chat did not answer. Try again in a moment, or use the Buttons page.", retryAfter: null };
}

/** The swap card at the amount the chat named. The amount is set first, so the panel opens on it; the card holds the amount from then on. */
function SwapCardAt({ amountIn, onOutcome }: { amountIn: bigint; onOutcome: (o: RunOutcome) => void }) {
  const live = useLive();
  const [ready, setReady] = useState(live.amountIn === amountIn);
  if (!ready && live.amountIn === amountIn) setReady(true);
  useEffect(() => {
    if (!ready) live.setAmountIn(amountIn);
    // Once, when the card opens: later the person may change the amount on the card itself.
  }, [ready, amountIn, live]);
  return ready ? <SwapPanel onOutcome={onOutcome} amountInCard /> : <p className={styles.line}>Opening the card…</p>;
}

function CardView({ card, onOutcome }: { card: Card; onOutcome: (o: RunOutcome) => void }) {
  if (card.kind === "swap") return <SwapCardAt amountIn={BigInt(card.amountIn)} onOutcome={onOutcome} />;
  return <OwnerPanel onOutcome={onOutcome} />;
}

export function ReactiveChat() {
  const live = useLive();
  const [input, setInput] = useState("");
  const [recentTx, setRecentTx] = useState<Hex | null>(null);
  const [state, setState] = useState<ChatState>(null);
  const [transport] = useState(() => new DefaultChatTransport<ReactiveUIMessage>({ api: "/api/reactive/chat" }));
  // After too many messages: when the next is taken, and the clock that counts down to it.
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const { messages, sendMessage, status, error, stop, setMessages } = useChat<ReactiveUIMessage>({
    transport,
    onError: (e) => {
      const { retryAfter } = chatError(e);
      const t = Date.now();
      setNow(t);
      setWaitUntil(retryAfter === null ? null : t + retryAfter * 1000);
    },
  });
  useEffect(() => {
    if (waitUntil === null) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [waitUntil]);
  const waitLeft = waitUntil === null ? 0 : Math.max(0, Math.ceil((waitUntil - now) / 1000));
  const busy = status === "submitted" || status === "streaming";
  const endRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  // A card waiting on the wallet or the chain: a newer card or a new chat would unmount it and lose its outcome.
  const [cardBusy, setCardBusy] = useState(false);
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const read = () => setCardBusy(log.querySelector('[data-phase="signing"], [data-phase="unconfirmed"]') !== null);
    const watch = new MutationObserver(read);
    watch.observe(log, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-phase"] });
    read();
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    let alive = true;
    fetch("/api/reactive/chat")
      .then((r) => r.json() as Promise<ChatState>)
      .then((s) => alive && setState(s))
      .catch(() => alive && setState({ open: false, scripted: false }));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (messages.length > 0) endRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [messages.length]);

  const closed = state !== null && !state.open;
  const send = (text: string) => {
    const t = text.trim();
    if (!t || busy || closed || cardBusy || waitLeft > 0) return;
    void sendMessage({ text: t }, { body: { ...(live.account ? { account: live.account } : {}), ...(recentTx ? { recentTx } : {}) } });
    setInput("");
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send(input);
  };

  // The newest card is the live one.
  let liveCard: string | null = null;
  for (const m of messages) if (m.parts.some((p) => p.type === "data-card")) liveCard = m.id;

  return (
    <section className={styles.chat} aria-label="Chat" data-panel="chat">
      {messages.length === 0 ? (
        <>
          <PoolSummary board={live.board} account={live.account} failing={live.boardFailing} simulated={REHEARSAL !== null} />
          <p className={styles.line}>
            Ask in your own words. The answers read the chain; the cards are signed in your wallet.
          </p>
          <PromptList prompts={PROMPTS} disabled={closed || busy || cardBusy || waitLeft > 0} onPick={send} />
        </>
      ) : (
        <div className={styles.bar}>
          <span className={styles.line}>{messages.length} {messages.length === 1 ? "message" : "messages"}</span>
          <button
            type="button"
            className="ds-btn"
            onClick={() => {
              setMessages([]);
              setRecentTx(null);
            }}
            disabled={busy || cardBusy}
          >
            New chat
          </button>
        </div>
      )}
      <div ref={logRef} className={styles.log} aria-live="polite">
        {messages.map((m) => (
          <div key={m.id} className={styles.msg} data-role={m.role}>
            {m.parts.map((p, i) => {
              if (p.type === "text") return p.text.trim() ? <p key={i} className={styles.bubble}>{p.text}</p> : null;
              if (p.type === "data-reads") {
                const results = p.data.results.filter((r) => r.ok);
                // A refusal, or a chain that did not answer: the sentence is the server's, and nothing was read for it.
                if (results.length === 0) return <p key={i} className={styles.line} data-row="unread">Nothing was read from the chain for this answer.</p>;
                return (
                  <details key={i} className={styles.reads} data-row="reads">
                    <summary>
                      {/* Simulated leads, so the folded line never cuts it off. */}
                      {results.some((r) => r.simulated) ? <><span className={panel.sim}>Simulated</span> </> : null}
                      Read from the chain: {results.map((r) => TOOL_LABEL[r.tool] ?? r.tool).join(", ")}
                    </summary>
                    <p className={styles.line}>The answer below is written from these reads, not by the model.</p>
                    <ul>
                      {results.flatMap((r, j) =>
                        r.say.map((s, k) => (
                          <li key={`${j}-${k}`}>
                            {k === 0 ? <span className={styles.readsTool}>{r.tool} · </span> : null}
                            {s}
                          </li>
                        )),
                      )}
                    </ul>
                  </details>
                );
              }
              if (p.type === "data-general") {
                return (
                  <p key={i} className={`${styles.line} ${styles.general}`} data-row="general">
                    {generalLine(p.data)}
                  </p>
                );
              }
              if (p.type === "data-card") {
                if (m.id !== liveCard) return <p key={i} className={styles.line}>This card made way for the newer one below.</p>;
                // While a question is out its answer may bring a newer card: nothing on this one starts meanwhile.
                return (
                  <fieldset key={`${m.id}-card`} className={styles.hold} disabled={busy} data-held={busy ? "true" : undefined}>
                    <CardView card={p.data} onOutcome={(o) => setRecentTx(o.hash)} />
                  </fieldset>
                );
              }
              return null;
            })}
          </div>
        ))}
        {status === "submitted" ? (
          <p className={styles.line} role="status">
            Reading the chain…
          </p>
        ) : null}
        {error ? (
          <p className={`${styles.line} ${styles.error}`} role="alert">
            {waitUntil === null ? (
              <>
                {chatError(error).message} <Link href={BUTTONS_PATH}>Buttons page →</Link>
              </>
            ) : waitLeft > 0 ? (
              `Too many messages just now. Try again in ${waitLeft} s.`
            ) : (
              "You can ask again now."
            )}
          </p>
        ) : null}
        {cardBusy ? (
          <p className={styles.line} role="status">
            The card is waiting on your wallet or the chain. Ask again once it has finished.
          </p>
        ) : null}
        <div ref={endRef} />
      </div>
      <form className={styles.composer} onSubmit={onSubmit}>
        <label htmlFor="reactive-input" className="lab-sr-only">
          Ask the Reactive platform
        </label>
        <input
          id="reactive-input"
          className={styles.input}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={closed ? "LLM not configured: use the Buttons page" : "Swap 1 USDC to ETH, open my pool, why…"}
          maxLength={400}
          disabled={closed || cardBusy}
          autoComplete="off"
        />
        {busy ? (
          <button type="button" className={styles.send} aria-label="Stop" onClick={() => void stop()}>
            ■
          </button>
        ) : (
          <button type="submit" className={styles.send} aria-label="Send" disabled={closed || cardBusy || waitLeft > 0 || !input.trim()}>
            ↑
          </button>
        )}
      </form>
      <p className={styles.foot}>
        {state === null ? "Checking the model…" : !state.open ? <>LLM not configured: use the <Link href={BUTTONS_PATH}>Buttons page</Link></> : state.scripted ? "Scripted model (no LLM key, local only)" : "Model: the same as the /hsk chat"} · The model picks what to read;
        the answer about pools and swaps is written from the chain&apos;s values. The chat never signs or sends; you sign on the card.
      </p>
    </section>
  );
}
