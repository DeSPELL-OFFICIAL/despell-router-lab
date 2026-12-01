"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { LiveProvider, useLive } from "@/components/reactive/live";
import { PoolList } from "@/components/reactive/pool-list";
import { ReactiveApp } from "@/components/reactive/reactive-app";
import { WatchBar } from "@/components/reactive/watch-bar";
import panel from "@/components/reactive/reactive.module.css";
import { PLATFORM, REHEARSAL } from "@/lib/reactive/deployment";
import { ReactiveChat } from "./reactive-chat";
import styles from "./reactive-chat.module.css";
import "@/components/landing/landing.css";

/*
  /reactive opens on the chat; the button page is one tab away and stays as
  it was, for when the chat is closed or slow. Which one is shown is kept in
  the address (?view=buttons), beside the button page's own #pool.
*/

type View = "chat" | "buttons";

const subscribe = (fn: () => void) => {
  window.addEventListener("popstate", fn);
  window.addEventListener("reactive-view", fn);
  window.addEventListener("hashchange", fn);
  return () => {
    window.removeEventListener("hashchange", fn);
    window.removeEventListener("popstate", fn);
    window.removeEventListener("reactive-view", fn);
  };
};
// The button page's own #pool link still opens it.
const viewNow = (): View => (new URLSearchParams(window.location.search).get("view") === "buttons" || window.location.hash === "#pool" ? "buttons" : "chat");

function setView(view: View) {
  const params = new URLSearchParams(window.location.search);
  if (view === "buttons") params.set("view", "buttons");
  else params.delete("view");
  const q = params.toString();
  // Leaving the buttons drops #pool too, or the hash would bring them back.
  const hash = view === "chat" && window.location.hash === "#pool" ? "" : window.location.hash;
  window.history.replaceState(null, "", `${window.location.pathname}${q ? `?${q}` : ""}${hash}`);
  window.dispatchEvent(new Event("reactive-view"));
}

export function ReactiveHome() {
  const view = useSyncExternalStore(subscribe, viewNow, () => "chat" as View);
  return (
    <div className={panel.app}>
      <div className={styles.modes} role="tablist" aria-label="How to use it">
        <button type="button" role="tab" className={styles.mode} aria-selected={view === "chat"} onClick={() => setView("chat")} id="view-chat" aria-controls="view-main">
          Chat
        </button>
        <button type="button" role="tab" className={styles.mode} aria-selected={view === "buttons"} onClick={() => setView("buttons")} id="view-buttons" aria-controls="view-main">
          Buttons
        </button>
      </div>
      <div role="tabpanel" id="view-main" aria-labelledby={view === "chat" ? "view-chat" : "view-buttons"}>
        {view === "buttons" || !PLATFORM ? (
          <ReactiveApp />
        ) : (
          <LiveProvider platform={PLATFORM}>
            <ChatScreen />
          </LiveProvider>
        )}
      </div>
    </div>
  );
}

function ChatScreen() {
  const { board, account, boardFailing } = useLive();
  return (
    <div className={panel.app}>
      {REHEARSAL ? (
        <p className={panel.watch} data-tone="warn" data-row="rehearsal">
          <span className={panel.sim}>Simulated</span> {REHEARSAL}
        </p>
      ) : null}
      <WatchBar />
      <div className={panel.grid}>
        <div className={panel.col}>
          <ReactiveChat />
        </div>
        <section className={panel.col} aria-labelledby="chat-pools-h">
          <div className={panel.panelHead}>
            <h2 id="chat-pools-h" className="lab-h2">
              Pools
            </h2>
            <Link href="/reactive/proof">Every change, read from the chain →</Link>
          </div>
          <PoolList board={board} account={account} failing={boardFailing} />
        </section>
      </div>
    </div>
  );
}
