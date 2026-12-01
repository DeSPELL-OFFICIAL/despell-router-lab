import type { ReactNode } from "react";
import type { Hex } from "viem";
import { poolState, type Pool } from "@/lib/reactive/board";
import { lasnaTxUrl, txUrl } from "@/lib/reactive/platform";
import styles from "./reactive.module.css";

/* Small parts the panels share. */

export function Chip({ pool, at }: { pool: Pool; at: number }) {
  const s = poolState(pool, at);
  return (
    <span className={styles.chip} data-tone={s.tone}>
      {s.label}
    </span>
  );
}

export function TxLink({ hash, lasna = false, children }: { hash: Hex; lasna?: boolean; children?: ReactNode }) {
  return (
    <a className={styles.mono} href={lasna ? lasnaTxUrl(hash) : txUrl(hash)} target="_blank" rel="noreferrer">
      {children ?? `${hash.slice(0, 10)}…${hash.slice(-6)}`}
    </a>
  );
}
