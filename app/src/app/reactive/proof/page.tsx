import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { HistoryView } from "@/components/reactive/history-view";
import { ProofPools } from "@/components/reactive/proof-pools";
import { isOpen } from "@/lib/open-tracks";
import { PLATFORM, REHEARSAL } from "@/lib/reactive/deployment";
import { historyToDraw } from "@/lib/reactive/history-source";
import { Measured } from "./measured";
import styles from "../page.module.css";

export const metadata: Metadata = isOpen("reactive") ? {
  title: "Proof · On-chain reflex · Reactive Omni",
  description: "Every fee change on the watched hook, the Reactive reaction to it and the mark it wrote, read from the chain, with the time between change and mark.",
} : {};

// The history is read on the server at most every 30 seconds, whoever asks; the pools above it are read by the browser.
// Once a whole history is drawn, a later read that lacks part of it fails the render, so the page drawn stays.
export const revalidate = 30;

export default async function Page() {
  if (!isOpen("reactive")) notFound();
  const answer = PLATFORM
    ? await historyToDraw({ hook: PLATFORM.hook, guard: PLATFORM.guard, tester: PLATFORM.tester, reflex: PLATFORM.reflex, fromBlock: PLATFORM.fromBlock, lasnaFromBlock: PLATFORM.lasnaFromBlock })
    : null;
  return (
    <main className={`lab-main ${styles.page}`}>
      <header className={styles.head}>
        <p className="lab-eyebrow">Reactive Omni · Proof</p>
        <h1 className="lab-h1">Every change, read from the chain</h1>
        <p className="lab-lede">
          Each fee change on the watched hook, the reaction on Reactive Lasna, and the mark on Base Sepolia, with links to all three
          transactions and the time from change to mark on Base Sepolia&apos;s own clock. Nothing here is typed in by hand.
        </p>
        <p className={styles.links}>
          <Link href="/reactive">← Swap or open a pool</Link>
        </p>
      </header>
      <section aria-labelledby="pools-h" className={styles.head}>
        <h2 id="pools-h" className="lab-h2">
          Pools now
        </h2>
        <ProofPools />
      </section>
      <section aria-labelledby="history-h" className={styles.head}>
        <h2 id="history-h" className="lab-h2">
          History
        </h2>
        <HistoryView answer={answer} rehearsal={REHEARSAL} />
      </section>
      <Measured />
    </main>
  );
}
