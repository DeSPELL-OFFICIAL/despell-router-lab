import Link from "next/link";
import type { ReactNode } from "react";
import { chainName, explorerUrl, isTestnet, liveOrders, sections, type ProofFile, type Slot } from "@/lib/hsk-proof/proof";
import { rowKey, type ProofReport, type RowReport, type RowState } from "@/lib/hsk-proof/read";
import styles from "./proof-view.module.css";

const STATE: Record<RowState, { label: string; tone: string }> = {
  success: { label: "Success", tone: styles.isOk },
  failed: { label: "Reverted", tone: styles.isBad },
  mismatch: { label: "Does not match", tone: styles.isBad },
  pending: { label: "Not mined yet", tone: styles.isWarn },
  no_receipt: { label: "No receipt served", tone: styles.isWarn },
  not_found: { label: "Not found", tone: styles.isBad },
  not_read: { label: "Not read", tone: styles.isWarn },
};

const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const utc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
const count = (n: number) => n.toLocaleString("en-US");
/** "a", "a and b", "a, b and c". */
const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

function Out({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return <span className={styles.mono}>{children}</span>;
  return (
    <a className={styles.mono} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function Line({ slot, report }: { slot: Slot; report: RowReport | null }) {
  if (!slot.row) {
    return (
      <li className={styles.line} data-state="none">
        <div className={styles.what}>
          <span className={styles.label}>{slot.label}</span>
          <span className={styles.note}>{slot.reason}</span>
        </div>
        <span className={styles.none}>none yet</span>
      </li>
    );
  }
  const { row } = slot;
  const r = report ?? { state: "not_read" as const, what: null, block: null, at: null, from: null };
  const s = STATE[r.state];
  return (
    <li className={styles.line} data-state={r.state}>
      <div className={styles.what}>
        <span className={styles.label}>
          {slot.label}
          {row.run && <span className={styles.run}>{row.run}</span>}
          {isTestnet(row.chainId) && (
            <span className={styles.run}>
              {chainName(row.chainId)} · <span>testnet</span>
            </span>
          )}
        </span>
        {r.what && <span className={styles.value}>{r.what}</span>}
        <span className={styles.note}>
          <Out href={explorerUrl(row.chainId, "tx", row.tx)}>{short(row.tx)}</Out>
          {r.block !== null && <span>block {count(r.block)}</span>}
          {r.at && <span>{utc(r.at)}</span>}
          {row.flowId && <span>HSP flow {row.flowId} (our statement, not on chain)</span>}
          {r.from && (
            <span>
              from <Out href={explorerUrl(row.chainId, "address", r.from)}>{short(r.from)}</Out>
            </span>
          )}
        </span>
      </div>
      <span className={`${styles.st} ${s.tone}`}>{s.label}</span>
    </li>
  );
}

function answer(value: boolean | null, yes: string, no: string): string {
  return value === null ? "not read" : value ? yes : no;
}

export function ProofView({ file, report, hspLive }: { file: ProofFile; report: ProofReport; hspLive: boolean }) {
  const { contract } = report;
  const orders = liveOrders(file);
  const single = orders.length === 1;
  const recorded = file.rows.some((r) => r.kind === "record");
  return (
    <main className={`lab-main ${styles.page}`}>
      <div className={styles.head}>
        <p className="lab-eyebrow">HashKey Chain · best-execution route market</p>
        <h1 className="lab-h1">On-chain proof</h1>
        <p className="lab-lede">
          One line per transaction. The status, block, time and amounts are read from the chain, not typed in. What does not exist yet says <q>none yet</q> and why.
        </p>
        <dl className={styles.meta}>
          <div>
            <dt>Contract on {chainName(file.record.chainId)} ({file.record.chainId})</dt>
            <dd>
              <Out href={explorerUrl(file.record.chainId, "address", file.record.address)}>{file.record.address}</Out>
            </dd>
          </div>
          <div>
            <dt>Code on chain</dt>
            <dd>{answer(contract.hasCode, "yes", "no")}</dd>
          </div>
          <div>
            <dt>Source on Blockscout</dt>
            <dd>{answer(contract.source && contract.source.verified, contract.source?.name ? `verified as ${contract.source.name}` : "verified", "not verified")}</dd>
          </div>
          <div>
            <dt>Records on Blockscout</dt>
            <dd>{contract.records === null ? "not read" : `${count(contract.records.count)}${contract.records.more ? "+" : ""}`}</dd>
          </div>
          <div>
            <dt>Read from the chains</dt>
            <dd>{utc(report.readAt)}</dd>
          </div>
        </dl>
      </div>
      {sections(file, hspLive).map((section) => (
        <section key={section.id} className={styles.section} aria-labelledby={`proof-${section.id}`}>
          <h2 id={`proof-${section.id}`} className={styles.h2}>
            {section.title}
          </h2>
          <ul className={styles.list}>
            {section.slots.map((slot) => (
              <Line key={slot.row ? rowKey(slot.row) : slot.label} slot={slot} report={slot.row ? (report.rows[rowKey(slot.row)] ?? null) : null} />
            ))}
          </ul>
        </section>
      ))}
      <section className={styles.section} aria-labelledby="proof-reading">
        <h2 id="proof-reading" className={styles.h2}>
          Reading this page
        </h2>
        <ul className={styles.method}>
          <li>Our statement, not read from the chain: the demo wallet is ours, Run 1 and Run 2 are two takes of the demo, and their HSP payment was simulated. An approval or swap from any other wallet does not match.</li>
          {orders.length > 0 && (
            <li>
              Our statement, not read from the chain: {listed(orders)} {single ? "was" : "were"} paid through HSP’s QA environment by our own test wallet and not by a user, for{" "}
              {single ? "a route of a demo seller we run" : "routes of demo sellers we run"}. Each amount is the one HSP asked for, for a price of 0.10 USD; why it differs is not known to us. When and how
              much is on the lines of each order.{recorded ? "" : " So far no record on HashKey Chain is listed."}
            </li>
          )}
          <li>Success means the receipt says so and its events show what the line says. Otherwise the line reads <q>does not match</q>.</li>
          <li>
            <q>No receipt served</q> means the transaction is in the block shown, but the nodes asked did not serve its receipt, so it has no verdict yet. <q>Not mined yet</q> is only for a transaction in no
            block.
          </li>
          <li>A verdict and its difference in bps appear only where a record on HashKey Chain carries them.</li>
        </ul>
        <p className={styles.back}>
          <Link href="/hsk">Back to the chat</Link>
        </p>
      </section>
    </main>
  );
}
