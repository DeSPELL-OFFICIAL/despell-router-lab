import type { Platform } from "@/lib/reactive/platform";
import { addressUrl } from "@/lib/reactive/platform";
import styles from "./reactive.module.css";

/* How another app uses the same marks: read one, or swap through the contract that reads it. */
export function ForApps({ platform }: { platform: Platform | null }) {
  const at = (name: string, address: string | undefined) =>
    address ? (
      <a className={styles.mono} href={addressUrl(address as `0x${string}`)} target="_blank" rel="noreferrer">
        {name} {address}
      </a>
    ) : (
      <span className={styles.dim}>{name} · not deployed yet</span>
    );
  return (
    <section className={styles.col} aria-labelledby="apps-h" data-row="for-apps">
      <h2 id="apps-h" className="lab-h2">
        For other apps
      </h2>
      <div className={styles.apps}>
        <div className={styles.panel}>
          <h3>Read a pool&apos;s mark</h3>
          <p className={styles.dim}>Any contract, wallet or agent can read it. No key, no fee.</p>
          <pre className={styles.code}>{`PoolGuardV2.statusOf(poolId) -> uint8
  0 Open · 1 Small cap · 2 Narrowed · 3 Blocked

GuardedSwap.isOpen(poolId)
  -> (open, status, change, reported)
  open = status < 2 && change == reported`}</pre>
          <p>{at("PoolGuardV2", platform?.guard)}</p>
        </div>
        <div className={styles.panel}>
          <h3>Swap only through open pools</h3>
          <p className={styles.dim}>GuardedSwap checks the mark inside the transaction, before it takes any USDC, and reverts otherwise.</p>
          <pre className={styles.code}>{`GuardedSwap.swapExactIn(
  key, zeroForOne, amountIn, minOut, deadline
) -> amountOut
reverts PoolNotOpen(poolId, status)
     or PoolChangeNotReported(poolId, change, reported)`}</pre>
          <p>{at("GuardedSwap", platform?.guardedSwap)}</p>
        </div>
      </div>
    </section>
  );
}
