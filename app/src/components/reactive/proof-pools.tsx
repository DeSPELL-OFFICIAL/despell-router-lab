"use client";

import { PLATFORM, REHEARSAL } from "@/lib/reactive/deployment";
import { LiveProvider, useLive } from "./live";
import { PoolList } from "./pool-list";
import { WatchBar } from "./watch-bar";
import styles from "./reactive.module.css";

/* The proof page's live part: every pool on the hook and the watch, read from the chain every 2 seconds. */
export function ProofPools() {
  if (!PLATFORM) return <p className={styles.dim}>Not deployed yet: there are no pools to read.</p>;
  return (
    <LiveProvider platform={PLATFORM}>
      <Inner />
    </LiveProvider>
  );
}

function Inner() {
  const { board, account, boardFailing } = useLive();
  return (
    <div className={styles.col}>
      {REHEARSAL ? (
        <p className={styles.watch} data-tone="warn" data-row="rehearsal">
          <span className={styles.sim}>Simulated</span> {REHEARSAL}
        </p>
      ) : null}
      <WatchBar />
      <PoolList board={board} account={account} failing={boardFailing} />
    </div>
  );
}
