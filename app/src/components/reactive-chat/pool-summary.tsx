"use client";

import Link from "next/link";
import { isAddressEqual, type Address } from "viem";
import { Chip } from "@/components/reactive/bits";
import panel from "@/components/reactive/reactive.module.css";
import { poolName, poolState, type Board } from "@/lib/reactive/board";
import { fmtFee } from "@/lib/swap/format";
import styles from "./reactive-chat.module.css";

/*
  The chat's first screen: one card with every pool the board read and its mark, read from the chain (no model). The
  same read the swap card quotes from; the button page has the full board.
*/
export function PoolSummary({ board, account, failing, simulated }: { board: Board | null; account: Address | null; failing: boolean; simulated: boolean }) {
  return (
    <section className={`${panel.panel} ${styles.summary}`} aria-labelledby="pool-summary-h" data-panel="pool-summary">
      <div className={panel.panelHead}>
        <h3 id="pool-summary-h">
          Pools now{simulated ? <> <span className={panel.sim}>Simulated</span></> : null}
        </h3>
        <Link href="/reactive/proof">Every change →</Link>
      </div>
      {!board ? (
        <p className={panel.dim}>{failing ? "Could not read the pools. The page tries again every 2 seconds." : "Reading the pools…"}</p>
      ) : board.pools.length === 0 ? (
        <p className={panel.dim}>No pools yet. Ask to open your pool.</p>
      ) : (
        <>
          <ul className={styles.summaryList} aria-label="Pools on the watched hook">
            {[...board.pools]
              .sort((a, b) => a.index - b.index)
              .map((pool) => {
                const s = poolState(pool, board.timestamp);
                return (
                  <li key={pool.id} className={styles.summaryRow} data-pool={poolName(pool.index)} data-tone={s.tone}>
                    <span className={styles.summaryName}>{poolName(pool.index)}</span>
                    <Chip pool={pool} at={board.timestamp} />
                    <span className={styles.summaryNote}>
                      fee {fmtFee(pool.lpFee)}
                      {account && isAddressEqual(pool.owner, account) ? " · yours" : ""}
                      {s.detail ? ` · ${s.detail}` : ""}
                    </span>
                  </li>
                );
              })}
          </ul>
          <p className={panel.dim}>
            Read at block {board.block.toString()}
            {board.total > board.pools.length ? ` · ${board.pools.length} of ${board.total} pools shown (the first and the newest)` : ""}
          </p>
        </>
      )}
    </section>
  );
}
