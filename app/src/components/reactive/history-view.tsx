import type { Hex } from "viem";
import type { HistoryAnswer } from "@/lib/reactive/history-source";
import { lasnaTxUrl, reactscanSearchUrl, txUrl } from "@/lib/reactive/platform";
import { statusName } from "@/lib/reactive/status";
import { summarizeTook, tookText, type Change } from "@/lib/reactive/trace";
import { fmtFee } from "@/lib/swap/format";
import styles from "./history.module.css";

/*
  Every change, reaction, mark and reopening the contracts logged, as read
  from the chain by the server (at most every 30 seconds). A list whose logs
  could not be read says so; it is never shown empty.
*/

const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const utc = (sec: number | null) => (sec === null ? "—" : new Date(sec * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC");

function Tx({ hash, lasna = false }: { hash: Hex; lasna?: boolean }) {
  return (
    <a className={styles.mono} href={lasna ? lasnaTxUrl(hash) : txUrl(hash)} target="_blank" rel="noreferrer">
      {short(hash)}
    </a>
  );
}

function ChangeRow({ c, read, simulated }: { c: Change; read: { marks: boolean; reactions: boolean }; simulated: boolean }) {
  const f = c.change;
  return (
    <li className={styles.row} data-row="change">
      <div className={styles.rowHead}>
        <span className={styles.when}>{utc(f.at)}</span>
        <span className={styles.mono} title={c.poolId}>
          pool {short(c.poolId)}
        </span>
        <span>{f.change === 1 ? `opened at ${fmtFee(f.newFee)}` : `fee ${fmtFee(f.oldFee)} → ${fmtFee(f.newFee)}`}</span>
        <span className={styles.took}>
          {c.mark ? tookText(c.took) : read.marks ? "no mark yet" : "marks not read"}
          {simulated && c.mark && c.took ? <span className={styles.simTag}>Simulated</span> : null}
        </span>
      </div>
      <ol className={styles.lines}>
        <li>
          <span className={styles.who}>Change · Base Sepolia</span>
          <span>
            <Tx hash={f.tx} /> · block {f.block.toString()}
          </span>
        </li>
        <li>
          <span className={styles.who}>Detect · Reactive Lasna</span>
          <span>
            {c.detect ? (
              <>
                <Tx hash={c.detect.tx} lasna /> · block {c.detect.block.toString()}
              </>
            ) : (
              <>
                {read.reactions ? "no reaction found" : "not read"} ·{" "}
                <a href={reactscanSearchUrl(f.tx)} target="_blank" rel="noreferrer">
                  look on Reactscan
                </a>
              </>
            )}
          </span>
        </li>
        <li>
          <span className={styles.who}>Mark · Base Sepolia</span>
          <span>
            {c.mark ? (
              <>
                <Tx hash={c.mark.tx} /> · {c.mark.kind === "kept" ? `kept ${statusName(c.mark.newStatus)}` : statusName(c.mark.newStatus)} · block {c.mark.block.toString()}
              </>
            ) : read.marks ? (
              "no mark yet"
            ) : (
              "not read"
            )}
          </span>
        </li>
      </ol>
    </li>
  );
}

export function HistoryView({ answer, rehearsal }: { answer: HistoryAnswer | null; rehearsal: string | null }) {
  if (!answer) return <p className={styles.note}>Not deployed yet: there is no history to read.</p>;
  if (!answer.ok)
    return (
      <div className={styles.fail} role="status" data-row="history-unread">
        <b>Could not read the history</b>
        <span>
          {answer.why}. This is not an empty history: the page tries again within a minute. Each change&apos;s transactions are also on{" "}
          <a href="https://sepolia.basescan.org" target="_blank" rel="noreferrer">
            Basescan
          </a>
          .
        </span>
      </div>
    );
  const h = answer.history;
  const sum = summarizeTook(h.changes);
  const changes = h.changes.filter((c) => c.change.change > 1 || c.mark);
  return (
    <div className={styles.col} data-row="history">
      {rehearsal ? (
        <p className={styles.sim}>
          <b>Simulated</b> {rehearsal}
        </p>
      ) : null}
      <dl className={styles.stats}>
        <div>
          <dt>Changes</dt>
          {/* The same changes the list below shows: openings only when they were marked. */}
          <dd>{h.read.fees ? changes.length : "not read"}</dd>
        </div>
        <div>
          <dt>Change to mark</dt>
          <dd>
            {sum ? `${sum.median.toFixed(sum.precision === "ms" ? 1 : 0)} s` : "—"}
            {sum && rehearsal ? <span className={styles.simTag}>Simulated</span> : null}
            <small>{sum ? `median · n = ${sum.n} · range ${sum.min.toFixed(1)}–${sum.max.toFixed(1)} s${sum.precision === "s" ? " · whole-second block times" : " · block milliseconds"}` : "no change marked yet"}</small>
          </dd>
        </div>
        <div>
          <dt>Reopened</dt>
          <dd>{h.read.marks ? h.reopens.length : "not read"}</dd>
        </div>
      </dl>
      {h.gaps.length > 0 ? (
        <p className={styles.note} data-row="gaps">
          Not read: {h.gaps.join("; ")}.
        </p>
      ) : null}
      <h3 className={styles.h3}>Changes, newest first</h3>
      {!h.read.fees ? (
        <p className={styles.note}>The hook&apos;s changes could not be read.</p>
      ) : changes.length === 0 ? (
        <p className={styles.note}>No fee change yet: pools have only been opened.</p>
      ) : (
        <ul className={styles.list}>
          {changes.map((c) => (
            <ChangeRow key={`${c.change.tx}-${c.change.logIndex}`} c={c} read={h.read} simulated={rehearsal !== null} />
          ))}
        </ul>
      )}
      <h3 className={styles.h3}>Reopened, newest first</h3>
      {!h.read.marks ? (
        <p className={styles.note}>PoolGuard&apos;s logs could not be read.</p>
      ) : h.reopens.length === 0 ? (
        <p className={styles.note}>No pool has been reopened yet.</p>
      ) : (
        <ul className={styles.list}>
          {h.reopens.map((r) => (
            <li key={`${r.tx}-${r.logIndex}`} className={styles.rowHead} data-row="reopen">
              <span className={styles.when}>{utc(r.at)}</span>
              <span className={styles.mono}>pool {short(r.poolId)}</span>
              <span>
                {r.tested ? `test passed${r.lossBps !== null ? ` · trial lost ${(r.lossBps / 100).toFixed(2)}%` : ""}` : "by PoolGuard's owner"} · was {statusName(r.oldStatus)}
              </span>
              <Tx hash={r.tx} />
            </li>
          ))}
        </ul>
      )}
      {h.flags.length > 0 ? (
        <>
          <h3 className={styles.h3}>Marked without a report</h3>
          <ul className={styles.list}>
            {h.flags.map((f) => (
              <li key={`${f.tx}-${f.logIndex}`} className={styles.rowHead}>
                <span className={styles.when}>{utc(f.at)}</span>
                <span className={styles.mono}>pool {short(f.poolId)}</span>
                <span>change {f.change} was not reported in time, so anyone could mark it {statusName(f.newStatus)}</span>
                <Tx hash={f.tx} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className={styles.note}>
        Read {utc(Math.floor(answer.readAt / 1000))} from {answer.source} · Base Sepolia up to block {h.head.base.toString()}
        {h.head.lasna !== null ? ` · Lasna up to block ${h.head.lasna.toString()}` : ""}. Times are Base Sepolia block times: the change and its mark are on the same chain.
      </p>
    </div>
  );
}
