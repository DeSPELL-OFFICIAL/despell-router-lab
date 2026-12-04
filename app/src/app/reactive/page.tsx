import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ReactiveHome } from "@/components/reactive-chat/reactive-home";
import { isOpen } from "@/lib/open-tracks";
import styles from "./page.module.css";

export const metadata: Metadata = isOpen("reactive") ? {
  title: "On-chain reflex · Reactive Omni",
  description:
    "Swap through pools a Reactive contract watches: when a pool changes, it is marked on-chain and the swap contract refuses it. Or open your own pool and take it through a change. Testnets, your own wallet.",
} : {};

/* The chat, one screen. The button page and the proof are small links in the head. */
export default function Page() {
  if (!isOpen("reactive")) notFound();
  return (
    <main className={`lab-main ${styles.page} ${styles.chatPage}`}>
      <header className={styles.head}>
        <div className={styles.top}>
          <p className="lab-eyebrow">Reactive Omni · Every Second Counts</p>
          <nav className={styles.nav} aria-label="Other views">
            <Link href="/reactive/buttons">Buttons</Link>
            <Link href="/reactive/proof">Proof</Link>
          </nav>
        </div>
        <h1 className="lab-h1">On-chain reflex</h1>
        <p className="lab-lede">
          Ask for a swap or for your own pool. When a pool on the watched hook changes its fee, a Reactive contract marks it on
          Base Sepolia: quotes here leave it out, and GuardedSwap refuses it inside the transaction.
        </p>
      </header>
      <ReactiveHome />
    </main>
  );
}
