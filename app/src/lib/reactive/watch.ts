import { age } from "./status";
import type { WatchHealth } from "./owner";

/*
  Whether the watch is running, from its money on both chains: a debt on
  either side stops it. When it is stopped a pool that changes gets no mark,
  and GuardedSwap refuses it because its newest change is not reported.
*/

export type WatchLine = { tone: "ok" | "warn" | "stop" | "plain"; title: string; detail: string | null };

export function watchLine(h: WatchHealth | null, failing: boolean): WatchLine {
  if (!h) return failing ? { tone: "warn", title: "Watch not checked", detail: "The watch's balances could not be read." } : { tone: "plain", title: "Checking the watch", detail: null };
  const owes = [h.guardDebt > 0n ? "PoolGuard owes the callback proxy" : null, h.reflexDebt !== null && h.reflexDebt > 0n ? "PoolReflex owes the Reactive network" : null].filter(Boolean);
  if (owes.length > 0) {
    // PoolReflexV2's receive() pays its debt when the transfer carries COVER_GAS (the tank's faucet delivery does); a
    // bare 2,300-gas transfer leaves it for coverDebt(). PoolGuard's is paid by a WatchTank top-up.
    const pays = h.reflexDebt !== null && h.reflexDebt > 0n ? " PoolReflex pays its own debt from the next lREACT the watch's faucet sends it, or anyone can call coverDebt() on it on Lasna." : "";
    return { tone: "stop", title: "Watch stopped: a pool that changes now is not swapped through", detail: `${owes.join(", and ")}. Marks resume once that is paid.${pays}` };
  }
  if (h.guardFunds === 0n || h.reflexFunds === 0n) {
    const empty = [h.guardFunds === 0n ? "PoolGuard" : null, h.reflexFunds === 0n ? "PoolReflex" : null].filter(Boolean).join(" and ");
    return { tone: "warn", title: "Watch nearly out of funds", detail: `${empty} has nothing left: the next change may get no mark, and its pool is then not swapped through.` };
  }
  if (h.reflexDebt === null || h.reflexFunds === null) return { tone: "warn", title: "Watch partly checked", detail: "Reactive Lasna did not answer, so PoolReflex's balance is not known." };
  return { tone: "ok", title: "Watch paid for", detail: null };
}

/** "Block 44123456 · read 1 s ago". */
export const readLine = (block: bigint | null, receivedAt: number | null, nowMs: number) => (block === null || receivedAt === null ? "Not read yet" : `Block ${block} · read ${age((nowMs - receivedAt) / 1000)} ago`);
