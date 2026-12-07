"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { PLATFORM, REHEARSAL } from "@/lib/reactive/deployment";
import { LiveProvider, useLive } from "./live";
import { OwnerPanel } from "./owner-panel";
import { PoolList } from "./pool-list";
import { SwapPanel } from "./swap-panel";
import { WatchBar } from "./watch-bar";
import styles from "./reactive.module.css";

/*
  The product: swap through pools Reactive watches, or open your own and take
  it through a change. One tab at a time (#pool for the owner's), the pools
  beside them, the watch's health above.
*/

type Tab = "swap" | "pool";
const subscribe = (fn: () => void) => {
  window.addEventListener("hashchange", fn);
  return () => window.removeEventListener("hashchange", fn);
};
const tabNow = (): Tab => (window.location.hash === "#pool" ? "pool" : "swap");

function setTab(tab: Tab) {
  const url = `${window.location.pathname}${window.location.search}${tab === "pool" ? "#pool" : ""}`;
  window.history.replaceState(null, "", url);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function ReactiveApp() {
  if (!PLATFORM) {
    return (
      <section className={styles.panel} data-row="not-deployed">
        <h3>Not deployed yet</h3>
        <p className={styles.dim}>The watched hook, PoolGuard and GuardedSwap are not on Base Sepolia yet. The measured runs below are.</p>
      </section>
    );
  }
  return (
    <LiveProvider platform={PLATFORM}>
      <Screen />
    </LiveProvider>
  );
}

function Screen() {
  const tab = useSyncExternalStore(subscribe, tabNow, () => "swap" as Tab);
  const { board, account, boardFailing } = useLive();
  return (
    <div className={styles.app}>
      {REHEARSAL ? (
        <p className={styles.watch} data-tone="warn" data-row="rehearsal">
          <span className={styles.sim}>Simulated</span> {REHEARSAL}
        </p>
      ) : null}
      <WatchBar />
      <div className={styles.grid}>
        <div className={styles.col}>
          <div className={styles.tabs} role="tablist" aria-label="What to do">
            <button type="button" role="tab" className={styles.tab} aria-selected={tab === "swap"} onClick={() => setTab("swap")} id="tab-swap" aria-controls="panel-main">
              Swap
            </button>
            <button type="button" role="tab" className={styles.tab} aria-selected={tab === "pool"} onClick={() => setTab("pool")} id="tab-pool" aria-controls="panel-main">
              My pool
            </button>
          </div>
          <div role="tabpanel" id="panel-main" aria-labelledby={tab === "swap" ? "tab-swap" : "tab-pool"}>
            {tab === "swap" ? <SwapPanel /> : <OwnerPanel />}
          </div>
        </div>
        <section className={styles.col} aria-labelledby="pools-h">
          <div className={styles.panelHead}>
            <h2 id="pools-h" className="lab-h2">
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
