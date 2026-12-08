"use client";

import type { Hex } from "viem";
import { fmtFee } from "@/lib/swap/format";
import type { Platform } from "@/lib/reactive/platform";
import { reactscanSearchUrl } from "@/lib/reactive/platform";
import { changeFor, traceBehind } from "@/lib/reactive/pool-trace";
import { statusName } from "@/lib/reactive/status";
import { TookLine, TxLink } from "./bits";
import { usePoolTrace } from "./use-live";
import styles from "./reactive.module.css";

/*
  One change and what answered it: the change on Base Sepolia, the reaction
  on Lasna, the mark on Base Sepolia, and the time between change and mark on
  Base Sepolia's own clock. What was not found is said, not guessed.

  The logs are read on their own clock, so they can trail the board. Given the
  board's number for the pool's newest change, an older change is never shown
  in its place.
*/
export function ChangeTrace({ platform, poolId, originTx, title, boardChange = null }: { platform: Platform; poolId: Hex; originTx: Hex | null; title?: string; boardChange?: number | null }) {
  const q = usePoolTrace(platform, poolId);
  const trace = q.data ?? null;
  const c = changeFor(trace, originTx);
  if (!trace) return <p className={styles.dim}>{q.isError ? "The pool's recent logs could not be read." : "Reading the pool's recent logs…"}</p>;
  if (traceBehind(trace, originTx, boardChange)) {
    return (
      <div className={styles.col} data-row="trace" data-mark="reading">
        {title ? <h3>{title}</h3> : null}
        <p className={styles.dim}>{"Reading this change's logs…"}</p>
      </div>
    );
  }
  if (!c) return <p className={styles.dim}>No change of this pool in the last {(trace.head - trace.from).toString()} blocks.</p>;
  const { change, detect, mark, took } = c;
  return (
    <div className={styles.col} data-row="trace" data-mark={mark ? "yes" : "no"}>
      {title ? <h3>{title}</h3> : null}
      {mark ? <TookLine took={took} /> : null}
      <ol className={styles.trace}>
        <li>
          <span className={styles.who}>Change · Base</span>
          <span>
            Fee {change.change === 1 ? `set to ${fmtFee(change.newFee)} at opening` : `${fmtFee(change.oldFee)} → ${fmtFee(change.newFee)}`} · <TxLink hash={change.tx} /> · block {change.block.toString()}
          </span>
        </li>
        <li>
          <span className={styles.who}>Detect · Lasna</span>
          <span>
            {detect ? (
              <>
                PoolReflex reacted · <TxLink hash={detect.tx} lasna /> · block {detect.block.toString()}
              </>
            ) : !trace.lasna ? (
              <>
                Not read: Reactive Lasna did not answer ·{" "}
                <a href={reactscanSearchUrl(change.tx)} target="_blank" rel="noreferrer">
                  look on Reactscan
                </a>
              </>
            ) : (
              <>
                No reaction found yet ·{" "}
                <a href={reactscanSearchUrl(change.tx)} target="_blank" rel="noreferrer">
                  look on Reactscan
                </a>
              </>
            )}
          </span>
        </li>
        <li>
          <span className={styles.who}>Mark · Base</span>
          <span>
            {mark ? (
              <>
                PoolGuard {mark.kind === "kept" ? `kept ${statusName(mark.newStatus)}` : `marked ${statusName(mark.newStatus)}`} · <TxLink hash={mark.tx} /> · block {mark.block.toString()}
              </>
            ) : (
              "No mark yet"
            )}
          </span>
        </li>
      </ol>
    </div>
  );
}
