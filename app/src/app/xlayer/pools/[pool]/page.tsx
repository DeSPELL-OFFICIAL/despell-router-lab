import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LivePoolPanel } from "@/components/circuit/live-pool-panel";
import { CIRCUIT, DEPLOYMENT, X_LAYER } from "@/lib/circuit/circuit";
import { livePoolFor } from "@/lib/circuit/live-judgment";
import { isOpen } from "@/lib/open-tracks";
import { X_LAYER_SWAP } from "@/lib/swap/chains";
import { short } from "@/lib/swap/format";

export const metadata: Metadata = isOpen("xlayer") ? { title: "Live pool judgment · X Layer TapeOut" } : {};

/** The trade amount the page judges for: one the card offers (`?amount=` in base units), else the smallest. */
function amountFrom(value: string | string[] | undefined): bigint {
  const text = typeof value === "string" && /^\d{1,12}$/u.test(value) ? value : null;
  const amount = text === null ? null : BigInt(text);
  return X_LAYER_SWAP.amounts.find((a) => a === amount) ?? X_LAYER_SWAP.amounts[0];
}

export default async function Page(props: PageProps<"/xlayer/pools/[pool]">) {
  if (!isOpen("xlayer")) notFound();
  const { pool: address } = await props.params;
  const pool = livePoolFor(address);
  if (!pool) notFound();
  const amount = amountFrom((await props.searchParams).amount);
  const { card } = pool;

  return (
    <main className="lab-main">
      <div style={{ display: "grid", gap: 12 }}>
        <p className="lab-eyebrow">X Layer TapeOut · live pool judgment</p>
        <h1 className="lab-h1">
          {pool.label} <span className="lab-h1-sub">· {X_LAYER.name}</span>
        </h1>
        <p className="lab-lede">
          The router&apos;s rules for this pool, built as a NAND circuit and taped out on X Layer, fed with what this page reads from the pool right now. Anyone can send
          the same 27 input bits to the circuit&apos;s <code>eval</code> and get the same judgment back. <Link href="/xlayer">Back to the card</Link>
        </p>
      </div>

      <section className="lab-panel" aria-labelledby="circuit-h">
        <h2 id="circuit-h" className="lab-h2">
          Circuit and card
        </h2>
        <dl className="lab-facts">
          <dt>Processor</dt>
          <dd className="ds-mono">
            <a href={`${X_LAYER.explorer}/address/${DEPLOYMENT.processor}`} target="_blank" rel="noreferrer">
              {DEPLOYMENT.processor}
            </a>{" "}
            · circuit #{String(DEPLOYMENT.circuitId)}
          </dd>
          <dt>Netlist</dt>
          <dd>
            {CIRCUIT.nand} NAND · {CIRCUIT.nIn} in · {CIRCUIT.nOut} out · sha256 <span className="ds-mono">{short(`0x${CIRCUIT.sha256}`)}</span> · rule version{" "}
            {CIRCUIT.ruleVersion}
          </dd>
          <dt>Pool</dt>
          <dd className="ds-mono">
            <a href={`${X_LAYER.explorer}/address/${card.pool}`} target="_blank" rel="noreferrer">
              {card.pool}
            </a>
          </dd>
          <dt>Card</dt>
          <dd>
            xlayer/cards/196/{card.pool}.json · stage {card.trust} · cap × {card.capMultiplier} · read at block {card.checkedBlock} (
            {new Date(card.checkedAtMs).toISOString().replace("T", " ").slice(0, 16)} UTC) · round trip {card.baseline.roundTripLossBps ?? "—"}bp
          </dd>
        </dl>
      </section>

      <LivePoolPanel address={card.pool} amount={amount.toString()} />
    </main>
  );
}
