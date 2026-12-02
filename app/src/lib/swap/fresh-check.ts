import { gateStopReason, type ContestGate } from "./view";

/*
  The check the signing loop awaits right before each transaction
  (sign-loop.ts `freshCheck`): the page's own check run again, then, on Base
  Sepolia, the pools left out. A reason stops signing before the wallet is
  asked; so does a failed read (the loop turns a rejection into a stop).
*/

export type RecheckGate = () => Promise<ContestGate>;

/** Why the run stops when the page took its check away between two transactions. */
export const RECHECK_GATE_GONE = "the page's check was taken away during signing";

/**
 * `currentGate`: returns the page's check as the page passes it now (the card keeps it in a ref). It is read again
 * before every transaction, so a page that hands the card a new function mid-run is asked with the new one, never an
 * older one kept from when signing started. Anything but "ok" stops ("waiting for …" or "held: …"). A check the page
 * had when signing started and no longer has stops too.
 * `poolCheck`: Base Sepolia's left-out pools, read again; its reason stops too.
 * Undefined when the page gave neither when signing started, so the loop skips the step.
 */
export function freshCheckFor(
  currentGate: () => RecheckGate | undefined,
  poolCheck: (() => Promise<string | null>) | undefined,
): (() => Promise<string | null>) | undefined {
  const hadGate = currentGate() !== undefined;
  if (!hadGate && !poolCheck) return undefined;
  return async () => {
    const gate = currentGate();
    if (gate) {
      const why = gateStopReason(await gate());
      if (why) return why;
    } else if (hadGate) {
      return RECHECK_GATE_GONE;
    }
    return poolCheck ? poolCheck() : null;
  };
}
