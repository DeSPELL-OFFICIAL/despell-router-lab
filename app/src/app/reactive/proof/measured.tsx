import { MarkNowCell } from "@/components/reactive/mark-now-cell";
import {
  hookPools,
  journalNewestFirst,
  markedStatus,
  oneDecimal,
  readMarksNow,
  reflexPage,
  shortHex,
  span,
  statusLabel,
  summarize,
  utc,
  type JournalEntry,
  type TxRef,
} from "@/lib/reflex";
import styles from "./measured.module.css";
import { PlatformMeasured } from "./platform-measured";


const STATUS_TONE: Record<number, string> = { 0: styles.isOpen, 1: styles.isNarrow, 2: styles.isNarrow, 3: styles.isBlocked };

function Status({ status }: { status: number }) {
  return <span className={`${styles.st} ${STATUS_TONE[status] ?? styles.isBlocked}`}>{statusLabel(reflexPage, status)}</span>;
}

function Tx({ tx: r }: { tx: TxRef | null }) {
  if (!r) return <span className="ds-dim">—</span>;
  return (
    <a className={styles.mono} href={r.url} target="_blank" rel="noreferrer">
      {shortHex(r.tx)}
    </a>
  );
}

function JournalItem({ j, open }: { j: JournalEntry; open: boolean }) {
  const pool = reflexPage.watchedPools[0];
  const status = markedStatus(j);
  const marked = status !== null;
  const kind = j.change?.kind ?? "change";
  return (
    <li>
      <details open={open} className={styles.ev}>
        <summary>
          <span className={styles.evTime}>{utc(j.at)}</span>
          <span className={styles.mono}>{shortHex(pool.poolId)}</span>
          <span className={styles.evWhat}>
            {marked ? <Status status={status} /> : <span className="ds-dim">{j.result === "kept" ? "already marked" : j.result}</span>}
            <span className={styles.mono}>
              {kind} · {j.change?.label}
            </span>
          </span>
          <span className={styles.evTook}>{marked ? `${j.seconds} s · ${j.blocks} blocks` : "—"}</span>
        </summary>
        <ol className={styles.lines}>
          <li>
            <span className={styles.who}>Pool · {reflexPage.chains.origin.name}</span>
            <span>
              Hook emits <b>FeeUpdated</b> {j.change?.label}
            </span>
            <span className={styles.ev2}>
              <Tx tx={j.origin} /> · block {j.origin?.block ?? "—"}
            </span>
          </li>
          {j.reactive ? (
            <li>
              <span className={styles.who}>Reaction · {reflexPage.chains.reactive.name}</span>
              <span>
                PoolReflex <b>react</b>: {kind} → callback requested
              </span>
              <span className={styles.ev2}>
                <Tx tx={j.reactive} /> · block {j.reactive.block}
                {j.origin ? (
                  <>
                    {" · "}
                    <a href={j.origin.reactscan} target="_blank" rel="noreferrer">
                      trace on Reactscan
                    </a>
                  </>
                ) : null}
              </span>
            </li>
          ) : null}
          {marked ? (
            <>
              <li>
                <span className={styles.who}>Mark · {reflexPage.chains.destination.name}</span>
                <span>
                  PoolGuard <b>mark</b> → {statusLabel(reflexPage, status)}, {j.seconds} s ({j.blocks} blocks) after the change
                </span>
                <span className={styles.ev2}>
                  <Tx tx={j.mark} /> · block {j.mark?.block}
                </span>
              </li>
              <li>
                <span className={styles.who}>Anyone reads</span>
                <span>
                  <b>statusOf</b>({shortHex(pool.poolId)}) returns {status} from block {j.mark?.block}
                </span>
                <span className={styles.ev2} />
              </li>
            </>
          ) : (
            <li>
              <span className={styles.who}>Mark · {reflexPage.chains.destination.name}</span>
              <span>
                {j.result === "kept"
                  ? "PoolGuard kept its tighter mark (MarkKept); nothing loosened"
                  : `No mark recorded for this run (${j.result})`}
              </span>
              <span className={styles.ev2}>{j.mark ? <Tx tx={j.mark} /> : null}</span>
            </li>
          )}
          {j.reopen ? (
            <li>
              <span className={styles.who}>Reopened</span>
              <span>The operator reopened the pool so the next change could be measured</span>
              <span className={styles.ev2}>
                <a className={styles.mono} href={j.reopen.url} target="_blank" rel="noreferrer">
                  {shortHex(j.reopen.tx)}
                </a>
              </span>
            </li>
          ) : null}
        </ol>
      </details>
    </li>
  );
}

/*
  Two fixed records, measured on testnets with every transaction linked: this
  platform's at its deployment, then the first contracts' before it (one hook,
  PoolReflex and PoolGuard). Only the "Mark now" column reads PoolGuard live.
*/
export async function Measured() {
  const page = reflexPage;
  const s = summarize(page);
  const pools = hookPools(page);
  const live = await readMarksNow(page, pools);
  const marksOn = live ? live.marks.filter((m) => m.status > 0).length : null;
  const journal = journalNewestFirst(page);
  const last = journal.find((j) => markedStatus(j) !== null);
  const guard = page.contracts.poolGuard;

  return (
    <section aria-labelledby="measured-h" className={styles.page} data-row="measured">
      <header className={styles.head}>
        <h2 id="measured-h" className="lab-h2">
          Measured
        </h2>
        <p className={styles.note}>
          Timed run by run on testnets, with every transaction linked. These numbers are fixed; the history above is read from
          the chain.
        </p>
      </header>

      <PlatformMeasured />

      <section aria-labelledby="first-h" className={styles.section}>
        <h3 id="first-h" className={styles.h3}>
          The first contracts, before this platform
        </h3>
        <p className={styles.note}>
          A fee change on one hook, a reaction on Reactive Lasna and a mark on PoolGuard: the same reflex, before pools could be
          opened by anyone. The sections below are theirs.
        </p>
        <dl className={styles.meta}>
          <div>
            <dt>Network</dt>
            <dd>{page.chains.origin.name} (testnet)</dd>
          </div>
          <div>
            <dt>Reaction</dt>
            <dd>{page.chains.reactive.name} (testnet)</dd>
          </div>
          <div>
            <dt>Mark contract</dt>
            <dd>
              <a className={styles.mono} href={guard.url} target="_blank" rel="noreferrer">
                PoolGuard {shortHex(guard.address)}
              </a>
            </dd>
          </div>
          <div>
            <dt>Measured</dt>
            <dd>{utc(page.measuredAt)}</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="glance-h" className={styles.section}>
        <h3 id="glance-h" className={styles.h3}>
          At a glance
        </h3>
        <dl className={styles.stats}>
          <div>
            <dt>Watched pools</dt>
            <dd>{pools.length}</dd>
          </div>
          <div>
            <dt>Marks on</dt>
            <dd>
              {marksOn ?? "—"}
              <small>{live ? `last read ${utc(live.readAt)} · PoolGuard` : "live read unavailable"}</small>
            </dd>
          </div>
          <div>
            <dt>Change to mark</dt>
            <dd>
              ≈ {oneDecimal((s.medianBlocks ?? NaN) * s.blockSeconds)} s<span className={styles.of}> ({s.medianBlocks} blocks)</span>
              <small>
                median · n = {s.n} · range {span(s.minBlocks, s.maxBlocks)} blocks · block time difference {span(s.minSeconds, s.maxSeconds)} s
              </small>
            </dd>
          </div>
          <div>
            <dt>Marked within 5 blocks</dt>
            <dd>
              {s.withinFiveBlocks}
              <span className={styles.of}> / {s.n}</span>
              <small>
                5 blocks ≈ {oneDecimal(5 * s.blockSeconds)} s · within 10 blocks (≈ {oneDecimal(10 * s.blockSeconds)} s):{" "}
                {s.withinTenBlocks} / {s.n}
              </small>
            </dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="marks-h" className={styles.section}>
        <h3 id="marks-h" className={styles.h3}>
          Marks
        </h3>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Pool</th>
                <th>Last change</th>
                <th>Change block</th>
                <th>Mark block</th>
                <th>Took</th>
                <th>Mark now</th>
              </tr>
            </thead>
            <tbody>
              {pools.map((pool) => {
                const now = live?.marks.find((m) => m.poolId === pool.poolId);
                const run = pool.measured ? last : undefined;
                return (
                  <tr key={pool.poolId}>
                    <td>
                      <span className={styles.mono}>{shortHex(pool.poolId)}</span>
                      <br />
                      <span className="ds-dim">{pool.label}</span>
                    </td>
                    <td>{run ? `fee ${run.change?.label ?? "—"}` : <span className="ds-dim">not measured</span>}</td>
                    <td className={styles.num}>{run?.origin?.block ?? "—"}</td>
                    <td className={styles.num}>{run?.mark?.block ?? "—"}</td>
                    <td className={styles.num}>{run ? `${run.seconds} s · ${run.blocks} blocks` : "—"}</td>
                    <td>
                      <MarkNowCell poolId={pool.poolId} initial={now?.status ?? null} labels={page.statusLabels} badgeClass={styles.st} tones={STATUS_TONE} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className={styles.note}>
          Each measured change was marked narrowed and then reopened by the operator, so the pool reads open between runs. Test
          pool B, on the same hook, was added after the measured runs as the quote&apos;s second route; its marks are not part of the
          timings.
        </p>
      </section>

      <section aria-labelledby="journal-h" className={styles.section}>
        <h3 id="journal-h" className={styles.h3}>
          Journal
        </h3>
        <ul className={styles.journal}>
          {journal.map((j, i) => (
            <JournalItem key={j.run} j={j} open={i === 0} />
          ))}
        </ul>
      </section>

      <section aria-labelledby="method-h" className={`${styles.section} ${styles.method}`}>
        <h3 id="method-h" className={styles.h3}>
          Method and limits
        </h3>
        <ul>
          <li>
            Testnets only. The pool and PoolGuard are on {page.chains.origin.name} ({page.chains.origin.chainId}); the reaction runs
            on {page.chains.reactive.name} ({page.chains.reactive.chainId}).
          </li>
          <li>
            Change to mark is the time between the fee change&apos;s block on {page.chains.origin.name} and the mark&apos;s block
            on {page.chains.destination.name}, the same chain. Its block timestamps are whole seconds, so the block gap is shown
            too: over these runs a block came every {s.blockSeconds.toFixed(2)} s. Lasna blocks are listed for reference only:
            the two chains do not share a clock.
          </li>
          <li>
            Marks only tighten. Flipping the fee back is another change, and it narrows the pool again rather than reopening it.
            In these first contracts only the operator reopened a pool, after each mark, so the next change could be measured. On
            the platform above anyone may, by passing the test.
          </li>
          <li>
            PoolGuard only records: any quote, wallet or agent can read it. Neither contract moves anyone&apos;s money.
          </li>
          <li>
            Contracts: hook{" "}
            <a className={styles.mono} href={page.contracts.hook.url} target="_blank" rel="noreferrer">
              {shortHex(page.contracts.hook.address)}
            </a>
            , PoolReflex{" "}
            <a className={styles.mono} href={page.contracts.poolReflex.url} target="_blank" rel="noreferrer">
              {shortHex(page.contracts.poolReflex.address)}
            </a>
            , PoolGuard{" "}
            <a className={styles.mono} href={guard.url} target="_blank" rel="noreferrer">
              {shortHex(guard.address)}
            </a>
            . Source and every hash: the repository&apos;s <code className="ds-mono">reactive/</code> folder.
          </li>
        </ul>
      </section>
    </section>
  );
}
