import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { XLayerSwap } from "@/components/circuit/xlayer-swap";
import { getContest } from "@/lib/contests";
import { SEEDED_POOL } from "@/lib/circuit/live-judgment";
import { circuitPageHref } from "@/lib/circuit/links";
import { isOpen } from "@/lib/open-tracks";

export const metadata: Metadata = isOpen("xlayer") ? { title: "X Layer TapeOut" } : {};

export default function Page() {
  if (!isOpen("xlayer")) notFound();
  const c = getContest("xlayer");
  return (
    <main className="lab-main">
      <div style={{ display: "grid", gap: 12 }}>
        <p className="lab-eyebrow">{c.hackathon}</p>
        <h1 className="lab-h1">{c.pitch}</h1>
        <p className="lab-lede">
          Swap USD₮0 for OKB on X Layer mainnet with your own wallet, through the Uniswap v3 {SEEDED_POOL.label.split(" · ")[0]} pool. Before the card can be signed, and
          again right before each transaction, this page reads that pool on X Layer: its code, owner, fee and reserves, and a buy and sell run as a call that sends
          nothing. What it reads becomes the 27 input pins of the router&apos;s pool judgment circuit, and the circuit taped out on X Layer judges them. The card holds
          when that judgment closes the pool&apos;s lane or blocks it, when it differs from the rule&apos;s, when part of the pool could not be read, or when X Layer
          cannot be reached. <Link href={circuitPageHref(SEEDED_POOL.card.pool)}>See the live pins</Link>.
        </p>
        <p className="lab-note">Real funds: 1, 5 or 20 USD₮0 per swap, and a little OKB for gas.</p>
      </div>
      <XLayerSwap />
    </main>
  );
}
