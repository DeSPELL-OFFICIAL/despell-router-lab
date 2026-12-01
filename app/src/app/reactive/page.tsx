import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ForApps } from "@/components/reactive/for-apps";
import { ReactiveHome } from "@/components/reactive-chat/reactive-home";
import { isOpen } from "@/lib/open-tracks";
import { PLATFORM } from "@/lib/reactive/deployment";
import styles from "./page.module.css";

export const metadata: Metadata = isOpen("reactive") ? {
  title: "On-chain reflex · Reactive Omni",
  description:
    "Swap through pools a Reactive contract watches: when a pool changes, it is marked on-chain about a second later and the swap contract refuses it. Or open your own pool and take it through a change. Testnets, your own wallet.",
} : {};

export default function Page() {
  if (!isOpen("reactive")) notFound();
  return (
    <main className={`lab-main ${styles.page}`}>
      <header className={styles.head}>
        <p className="lab-eyebrow">Reactive Omni · Every Second Counts</p>
        <h1 className="lab-h1">On-chain reflex</h1>
        <p className="lab-lede">
          When a pool on the watched hook changes its fee, a Reactive contract sees it on Reactive Lasna and marks the pool on Base
          Sepolia. Quotes here leave a marked pool out, and GuardedSwap refuses it inside the transaction, so a swap signed just
          before the change does not go through it. A pool opens again only by passing a test anyone can run.
        </p>
        <p className={styles.links}>
          <Link href="/reactive/proof">Every change, reaction and mark, read from the chain →</Link>
        </p>
      </header>
      <ReactiveHome />
      <ForApps platform={PLATFORM} />
    </main>
  );
}
