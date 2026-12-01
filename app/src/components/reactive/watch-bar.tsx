"use client";

import { fmtEth } from "@/lib/swap/format";
import { watchLine } from "@/lib/reactive/watch";
import { useLive } from "./live";
import styles from "./reactive.module.css";

/* One line above everything: whether the watch is paid for, and how fresh the page's read is. */
export function WatchBar() {
  const { watch, watchFailing, board, now, params } = useLive();
  const line = watchLine(watch, watchFailing);
  const age = board && now ? Math.max(0, Math.round((now - board.receivedAt) / 1000)) : null;
  return (
    <div className={styles.watch} data-tone={line.tone} role="status" data-row="watch">
      <span className={styles.watchDot} aria-hidden="true" />
      <b>{line.title}</b>
      {line.detail ? <span>{line.detail}</span> : null}
      {params ? <span className={styles.dim}>watch fee {fmtEth(params.watchFee)} ETH a change</span> : null}
      <span className={styles.watchEnd}>{board ? `block ${board.block} · read ${age ?? 0} s ago` : "not read yet"}</span>
    </div>
  );
}
