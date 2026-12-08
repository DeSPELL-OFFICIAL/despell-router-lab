import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ForApps } from "@/components/reactive/for-apps";
import { ReactiveApp } from "@/components/reactive/reactive-app";
import { isOpen } from "@/lib/open-tracks";
import { PLATFORM } from "@/lib/reactive/deployment";
import styles from "../page.module.css";
import "@/components/landing/landing.css";

export const metadata: Metadata = isOpen("reactive") ? {
  title: "Buttons · On-chain reflex · Reactive Omni",
  description:
    "The swap card, your own pool and every pool on the watched hook, without the chat. Testnets, your own wallet.",
} : {};

/* The button page, as it was under the Buttons tab: swap, My pool (#pool), the pools board, and the contracts for apps. */
export default function ButtonsPage() {
  if (!isOpen("reactive")) notFound();
  return (
    <main className={`lab-main ${styles.page}`}>
      <header className={styles.head}>
        <div className={styles.top}>
          <p className="lab-eyebrow">Reactive Omni · Every Second Counts</p>
          <nav className={styles.nav} aria-label="Other views">
            <Link href="/reactive">Chat</Link>
            <Link href="/reactive/proof">Proof</Link>
          </nav>
        </div>
        <h1 className="lab-h1">On-chain reflex</h1>
        <p className="lab-lede">
          When a pool on the watched hook changes its fee, a Reactive contract sees it on Reactive Lasna and marks the pool on Base
          Sepolia. Quotes here leave a marked pool out, and GuardedSwap refuses it inside the transaction, so a swap signed just
          before the change does not go through it.
        </p>
      </header>
      <ReactiveApp />
      <ForApps platform={PLATFORM} />
    </main>
  );
}
