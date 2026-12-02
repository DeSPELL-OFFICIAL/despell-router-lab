"use client";

import { encodeOutput } from "@despell-lab/xlayer/src/bits.ts";
import { useLiveCheck } from "@/components/circuit/use-live-check";
import { evaluateLocally, X_LAYER } from "@/lib/circuit/circuit";
import { HOLD_TITLE, holdItems, MISMATCH_TITLE, REFUSED_TITLE, sameJudgment, show, UNREACHABLE_TITLE, type CircuitCheck } from "@/lib/circuit/check";
import { livePoolFor, type LiveReading } from "@/lib/circuit/live-judgment";
import { liveReasons } from "@/lib/circuit/live-pins";
import { inputRows, outputRows } from "@/lib/circuit/pins";
import { fmtEth, fmtUsdc } from "@/lib/swap/format";
import { PinTable } from "./pin-table";

const hex32 = (n: number) => `0x${(n >>> 0).toString(16).padStart(7, "0")}`;

function verdict(check: CircuitCheck): { text: string; items?: string; tone: "ok" | "stop" | "plain" } {
  switch (check.kind) {
    case "checking":
      return { text: "Reading the pool on X Layer…", tone: "plain" };
    case "unreachable":
      return { text: UNREACHABLE_TITLE, items: check.reason, tone: "stop" };
    case "refused":
      return { text: REFUSED_TITLE[check.problem], items: check.reason, tone: "stop" };
    case "differs":
      return { text: MISMATCH_TITLE, items: `rule: ${show(check.reading.step.judgment)} · circuit: ${show(check.circuit)}`, tone: "stop" };
    case "same":
      return check.hold === null
        ? { text: `The trade may go on: ${show(check.circuit)}`, tone: "ok" }
        : { text: HOLD_TITLE[check.hold], items: holdItems(check.hold, check.reading).replace(/^· /u, ""), tone: "stop" };
  }
}

/**
 * The live judgment of one pool, in full: what was read at one X Layer block, the round trips, what changed since the
 * card, the 27 pins with where each came from, the rule's judgment and the circuit's from X Layer. [Re-judge] reads
 * it all again.
 */
export function LivePoolPanel({ address, amount }: { address: string; amount: string }) {
  const pool = livePoolFor(address)!;
  const amountRaw = BigInt(amount);
  const { check, rejudge, asking, rejudgeFailed } = useLiveCheck(pool, amountRaw);
  const v = verdict(check);
  const reading = check.kind === "checking" || check.kind === "unreachable" ? null : check.reading;
  return (
    <>
      <section className="lab-panel" aria-labelledby="live-h" data-circuit={check.kind}>
        <div className="lab-panel-head">
          <h2 id="live-h" className="lab-h2">
            Live judgment · {fmtUsdc(amountRaw)} USD₮0
          </h2>
          <button type="button" className="ds-btn is-primary" data-action="rejudge" onClick={rejudge} disabled={asking}>
            {asking ? "Reading X Layer…" : "Re-judge on X Layer"}
          </button>
        </div>
        <p className={`lab-circuit-verdict is-${v.tone}`} role="status">
          {v.text}
        </p>
        {v.items ? <p className="lab-note">{v.items}</p> : null}
        {rejudgeFailed && (
          <p className="lab-note" data-rejudge="failed">
            The last re-judge did not reach X Layer, so nothing is judged now and the card is held.
          </p>
        )}
      </section>
      {reading ? <Reading address={address} reading={reading} check={check} /> : null}
    </>
  );
}

function Reading({ address, reading, check }: { address: string; reading: LiveReading; check: CircuitCheck }) {
  const pool = livePoolFor(address)!;
  const { step } = reading;
  const n = step.numbers;
  const local = evaluateLocally(step.input);
  const circuit = check.kind === "same" || check.kind === "differs" ? check : null;
  return (
    <>
      <section className="lab-panel" aria-labelledby="read-h">
        <h2 id="read-h" className="lab-h2">
          Read at X Layer block {step.block}
        </h2>
        <p className="lab-note">
          Every field below was read at this one block. The round trips are <code>eth_call</code>s: the probe contract is placed at a fresh address for the call only
          (probe nonce <span className="ds-mono">{step.probeNonce}</span>), buys the pool&apos;s other token with OKB and sells it straight back. Nothing is sent.
        </p>
        <div className="lab-table-wrap">
          <table className="lab-table">
            <thead>
              <tr>
                <th scope="col">Round trip</th>
                <th scope="col">In (OKB)</th>
                <th scope="col">Back (OKB)</th>
                <th scope="col">Loss</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {step.probes.map((p) => (
                <tr key={p.size} data-probe={p.size}>
                  <td>{p.size}</td>
                  <td className="ds-mono">{p.amountIn === null ? "—" : fmtEth(p.amountIn)}</td>
                  <td className="ds-mono">{p.soldBack === null ? "—" : fmtEth(p.soldBack)}</td>
                  <td>{p.lossBps === null ? "—" : `${p.lossBps}bp`}</td>
                  <td>{p.status.replace(/_/gu, " ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <dl className="lab-facts">
          <dt>Round trip loss</dt>
          <dd>{n.opening.lossBps === null ? "not measured on all three sizes" : `${n.opening.lossBps}bp, the worst of three`}</dd>
          <dt>Pool fee share</dt>
          <dd>{n.roundTripFeeBps === null ? "—" : `${n.roundTripFeeBps}bp (two legs at the pool's fee)`}</dd>
          <dt>Hidden loss</dt>
          <dd>{n.hiddenLossBps === null ? "—" : `${n.hiddenLossBps}bp`}</dd>
          <dt>Sell reverted</dt>
          <dd>{n.roundTrip.sellReverted === null ? "not measured" : n.roundTrip.sellReverted ? "yes" : "no"}</dd>
          <dt>Code as on the card</dt>
          <dd>{n.codeHashMatches === null ? "not read" : n.codeHashMatches ? "yes" : "no"}</dd>
          <dt>Changes since the card</dt>
          <dd data-changes={step.changes.length}>
            {step.changes.length === 0 ? "none" : step.changes.map((c) => `${c.kind} (${c.before ?? "—"} → ${c.after ?? "—"})`).join(", ")}
          </dd>
        </dl>
      </section>

      <section className="lab-panel" aria-labelledby="inputs-h">
        <h2 id="inputs-h" className="lab-h2">
          Input bits
        </h2>
        <p className="lab-note">
          What was read, as the circuit&apos;s 27 input pins. Vector <span className="ds-mono">{hex32(local.vector)}</span>, packed little end first for{" "}
          <code>eval</code>.
        </p>
        <PinTable rows={inputRows(local.vector, liveReasons(pool, reading))} />
      </section>

      <section className="lab-panel" aria-labelledby="out-h">
        <h2 id="out-h" className="lab-h2">
          Judgment
        </h2>
        {circuit ? (
          <>
            <PinTable rows={outputRows(encodeOutput(circuit.circuit))} caption="The circuit's output pins on X Layer" />
            <p className="lab-note">
              <code>eval({String(circuit.deployment.circuitId)}, inputs)</code> on processor{" "}
              <a href={`${X_LAYER.explorer}/address/${circuit.deployment.processor}`} target="_blank" rel="noreferrer" className="ds-mono">
                {circuit.deployment.processor}
              </a>{" "}
              at X Layer block {String(circuit.block)}: <b>{show(circuit.circuit)}</b>. The rule on the same pins: <b>{show(step.judgment)}</b> (
              {sameJudgment(circuit.circuit, step.judgment) ? "the same" : "different"}). The committed netlist run gate by gate on this page:{" "}
              <b>{show(local.judgment)}</b>.
            </p>
          </>
        ) : (
          <p className="lab-note">
            The circuit gave no judgment. The rule on these pins: <b>{show(step.judgment)}</b>; the committed netlist run on this page: <b>{show(local.judgment)}</b>.
          </p>
        )}
      </section>
    </>
  );
}
