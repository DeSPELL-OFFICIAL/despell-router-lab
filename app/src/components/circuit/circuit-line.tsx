import type { Route } from "next";
import Link from "next/link";
import { circuitLine, liveMark, type CircuitCheck } from "@/lib/circuit/check";

/**
 * "Pool judgment circuit #1 · unknown, deep lane · live · X Layer block … · View pins": the one line a card's check
 * box shows for the live judgment. The link is not called "Details": the check box's own toggle already is.
 * `onRejudge`, when given, adds [Re-judge] (the card passes it only while it holds: `rejudgeOffered`).
 */
export function CircuitLine({
  check,
  href,
  rejudgeFailed = false,
  onRejudge,
}: {
  check: CircuitCheck;
  href: Route;
  rejudgeFailed?: boolean;
  onRejudge?: () => void;
}) {
  const line = circuitLine(check);
  const mark = liveMark(check);
  return (
    <>
      <span>{line.circuit}</span>
      <span aria-hidden="true">·</span>
      <span className={`lab-circuit-status is-${line.tone}`} data-circuit={check.kind}>
        {line.status}
      </span>
      {rejudgeFailed ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="lab-circuit-source">re-judge failed</span>
        </>
      ) : null}
      {mark ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="lab-circuit-source">{mark}</span>
        </>
      ) : null}
      {onRejudge ? (
        <>
          <span aria-hidden="true">·</span>
          <button type="button" className="lab-circuit-rejudge" data-action="rejudge" onClick={onRejudge}>
            Re-judge
          </button>
        </>
      ) : null}
      <span aria-hidden="true">·</span>
      <Link href={href}>View pins</Link>
    </>
  );
}
