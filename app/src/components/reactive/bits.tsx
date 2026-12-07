import type { ReactNode } from "react";
import type { Hex } from "viem";
import { poolState, type Pool } from "@/lib/reactive/board";
import { lasnaTxUrl, txUrl } from "@/lib/reactive/platform";
import { REHEARSAL } from "@/lib/reactive/deployment";
import { tookDetail, type Took } from "@/lib/reactive/trace";
import styles from "./reactive.module.css";

/* Small parts the panels share. */

/**
 * The time from a change to its mark. On a build for a fork (no Reactive network there) the seconds are not measured,
 * and it says so beside the number itself, so a cropped picture of it still does.
 */
export function TookLine({ took, simulated = REHEARSAL !== null }: { took: Took | null; simulated?: boolean }) {
  return (
    <p className={styles.took}>
      {took ? `${took.precision === "ms" ? took.seconds.toFixed(1) : took.seconds} s` : "—"}{" "}
      {simulated ? <span className={styles.sim}>Simulated</span> : null} <small>from change to mark · {tookDetail(took)}</small>
    </p>
  );
}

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
