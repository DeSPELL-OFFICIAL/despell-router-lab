import { platformLatency, type MeasuredRun, type PlatformLatency } from "@/lib/reactive/latency-record";
import { lasnaTxUrl, txUrl } from "@/lib/reactive/platform";
import { feeChange, statusName } from "@/lib/reactive/status";
import { shortHex, span, utc } from "@/lib/reflex";
import { fmtFee } from "@/lib/swap/format";
import styles from "./measured.module.css";

const Link = ({ href, label }: { href: string; label: string }) => (
  <a className={styles.mono} href={href} target="_blank" rel="noreferrer">
    {label}
  </a>
);

function Row({ r }: { r: MeasuredRun }) {
  return (
    <tr>
      <td className={styles.num}>{r.change}</td>
      <td className={styles.num}>{r.oldFee === 0 ? `opened at ${fmtFee(r.newFee)}` : feeChange(r.oldFee, r.newFee)}</td>
      <td>
        {r.result === "kept" ? <span className="ds-dim">kept </span> : null}
        <span className={`${styles.st} ${styles.isNarrow}`}>{statusName(r.status)}</span>
      </td>
      <td className={styles.num}>
        {r.seconds} s · {r.blocks} blocks
      </td>
      <td className={styles.num}>
        <Link href={txUrl(r.feeTx)} label="change" /> · <Link href={lasnaTxUrl(r.reactionTx)} label="reaction" /> · <Link href={txUrl(r.markTx)} label="mark" />
      </td>
    </tr>
  );
}

/*
  This platform's own record, taken at its deployment: how long Reactive took
  from each fee change to its mark. Numbers measured on the testnets, fixed at
  build time, every transaction linked.
*/
export function PlatformMeasured({ record = platformLatency }: { record?: PlatformLatency }) {
  const s = record.summary;
  return (
    <section aria-labelledby="platform-measured-h" className={styles.section}>
      <h3 id="platform-measured-h" className={styles.h3}>
        This platform, at its deployment
      </h3>
      <p className={styles.note}>
        Measured {utc(record.measuredAt)} on the deployment&apos;s first visit: one pool (<span className={styles.mono}>{shortHex(record.poolId)}</span>)
        through {s.changes} fee changes on OpenFeeHook, each seen by PoolReflexV2 on Reactive Lasna and marked on PoolGuardV2 on
        Base Sepolia. Contracts from commit <span className={styles.mono}>{record.commit.slice(0, 7)}</span>.
      </p>
      <dl className={styles.stats}>
        <div>
          <dt>Fee changes</dt>
          <dd>{s.changes}</dd>
        </div>
        <div>
          <dt>Marked by Reactive</dt>
          <dd>
            {s.reported}
            <span className={styles.of}> / {s.changes}</span>
            <small>{s.missing === 0 ? "none missing" : `${s.missing} not marked`}</small>
          </dd>
        </div>
        <div>
          <dt>Change to mark</dt>
          <dd>
            {s.medianSeconds} s<span className={styles.of}> ({s.medianBlocks} blocks)</span>
            <small>median · range {span(s.minSeconds, s.maxSeconds)} s</small>
          </dd>
        </div>
        <div>
          <dt>90th percentile</dt>
          <dd>
            {s.p90Seconds} s
            <small>slowest {s.maxSeconds} s</small>
          </dd>
        </div>
      </dl>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Change</th>
              <th>Fee</th>
              <th>Mark</th>
              <th>Change to mark</th>
              <th>Transactions</th>
            </tr>
          </thead>
          <tbody>
            {record.runs.map((r) => (
              <Row key={r.change} r={r} />
            ))}
          </tbody>
        </table>
      </div>
      <p className={styles.note}>
        Change to mark is the time between the change&apos;s block and its mark&apos;s block, both on Base Sepolia, matched by the
        change&apos;s transaction. Block times are whole seconds, so the blocks between are shown too. The reaction on Lasna is
        linked, not timed: the two chains do not share a clock. &quot;Kept&quot; is a change to a pool already marked: the
        mark stays, and only the test reopens the pool.
      </p>
    </section>
  );
}
