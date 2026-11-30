import type { ReactNode } from "react";
import type { Check } from "@/lib/hsk-chat/checks";

/* Shared pieces for the /hsk chat cards: same ds- parts as the signing card. */

/** A tool's formatted amount cut (never rounded up) to `places` decimals for a narrow card; the full value stays in Details. */
export function trimAmount(formatted: string, places = 8): string {
  const [whole, frac] = formatted.split(".");
  if (!frac || frac.length <= places) return formatted;
  const cut = frac.slice(0, places).replace(/0+$/, "");
  return cut ? `${whole}.${cut}` : whole;
}

export const short = (v: string, head = 6, tail = 4) => (v.length > head + tail + 1 ? `${v.slice(0, head)}…${v.slice(-tail)}` : v);

export function Badges({ badges }: { badges: readonly string[] }) {
  if (badges.length === 0) return null;
  return (
    <div className="hsk-badges" data-row="badges">
      {badges.map((b) => (
        <span key={b} className="hsk-badge">
          {b}
        </span>
      ))}
    </div>
  );
}

export function Row({ k, children, note }: { k: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="ds-flow" data-row={k.toLowerCase()}>
      <span className="ds-flow-k">{k}</span>
      <span className="ds-flow-v">{children}</span>
      {note !== undefined && <span className="ds-flow-u">{note}</span>}
    </div>
  );
}

/** The card's own check: what it compared and, if anything failed, each problem. Its button needs `ok`. */
export function CheckBox({ check, okTitle, items, detail }: { check: Check; okTitle: ReactNode; items?: string; detail?: ReadonlyArray<readonly [string, ReactNode]> }) {
  const tone = check.ok ? "ok" : "stop";
  const rows = detail ?? [];
  const head = (
    <>
      <span className="ds-sum-mark" aria-hidden="true">
        {check.ok ? "✓" : "!"}
      </span>
      <span className="ds-sum-title">
        <b>{check.ok ? okTitle : "Card check failed"}</b>
        {check.ok && items && <span className="items"> {items}</span>}
      </span>
      {!check.ok && (
        <span className="ds-sum-line" data-row="problems">
          {check.problems.join(" ")}
        </span>
      )}
    </>
  );
  if (rows.length === 0) {
    return (
      <div className={`ds-sum is-${tone}`} data-row="check" data-check={tone}>
        <div className="ds-sum-head">{head}</div>
      </div>
    );
  }
  return (
    <details className={`ds-sum is-${tone}`} data-row="check" data-check={tone}>
      <summary className="ds-sum-head">
        {head}
        <span className="ds-sum-toggle">
          <span className="when-closed">Details</span>
          <span className="when-open">Hide</span>
        </span>
      </summary>
      <dl className="ds-sum-detail">
        {rows.map(([k, v], i) => (
          <div key={i} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function CardShell({
  title,
  scope,
  meta,
  kind,
  children,
}: {
  title: string;
  scope?: string;
  meta?: ReactNode;
  kind: string;
  children: ReactNode;
}) {
  return (
    <section className="ds-card hsk-card" data-card={kind} aria-label={`${title} card`}>
      <div className="ds-card-head">
        <div className="ds-card-title">
          <span>{title}</span>
          {scope && <span className="scope">{scope}</span>}
        </div>
        <div className="ds-card-meta">{meta}</div>
      </div>
      {children}
    </section>
  );
}

export function Pill({ children, accent }: { children: ReactNode; accent?: boolean }) {
  return (
    <span className={accent ? "ds-status is-accent" : "ds-status"}>
      <i />
      {children}
    </span>
  );
}
