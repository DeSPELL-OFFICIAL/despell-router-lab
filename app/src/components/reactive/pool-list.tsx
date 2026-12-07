"use client";

import { bestQuote, isOpenPool, poolFacts, poolName, poolState, type Board } from "@/lib/reactive/board";
import { fmtEth, fmtUsdc } from "@/lib/swap/format";
import type { Address } from "viem";
import { Chip } from "./bits";
import styles from "./reactive.module.css";

/*
  Every pool on the watched hook, read at one block: its mark and how old it
  is, its fee, and what it would pay for the amount on the card. "Route" says
  what the quote does with it.
*/
export function PoolList({ board, account, failing }: { board: Board | null; account: Address | null; failing: boolean }) {
  if (!board) return <p className={styles.dim}>{failing ? "Could not read the pools. The page tries again every 2 seconds." : "Reading the pools…"}</p>;
  if (board.pools.length === 0) return <p className={styles.dim}>No pools yet. Open the first one under My pool.</p>;
  const best = bestQuote(board)?.pool.id;
  return (
    <ul className={styles.pools} aria-label="Pools on the watched hook">
      {[...board.pools]
        .sort((a, b) => a.index - b.index)
        .map((pool) => {
          const route = pool.id === best ? "best" : !isOpenPool(pool) ? "out" : "in";
          const s = poolState(pool, board.timestamp);
          return (
            <li key={pool.id} className={styles.pool} data-route={route} data-pool={poolName(pool.index)}>
              <span className={styles.poolName}>
                {poolName(pool.index)}
                <Chip pool={pool} at={board.timestamp} />
                <span className={styles.route} data-route={route}>
                  {route === "best" ? "Route" : route === "out" ? "Left out" : pool.pays > 0n ? "Open" : "Too small"}
                </span>
              </span>
              <span className={styles.poolPays}>{pool.pays > 0n ? `${fmtEth(pool.pays)} ETH` : <span className={styles.dim}>cannot fill</span>}</span>
              <span className={styles.poolLine}>
                <span>{poolFacts(pool, account)}</span>
                {s.detail ? <span>{s.detail}</span> : null}
                <span className={styles.mono}>{pool.id.slice(0, 10)}…</span>
              </span>
            </li>
          );
        })}
      <li className={styles.dim} style={{ listStyle: "none", fontSize: 12.5 }}>
        For {fmtUsdc(board.amountIn)} USDC · block {board.block.toString()}
        {board.total > board.pools.length ? ` · ${board.pools.length} of ${board.total} pools shown (the first and the newest)` : ""}
      </li>
    </ul>
  );
}
