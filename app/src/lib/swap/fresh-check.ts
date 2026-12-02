import { gateStopReason, type ContestGate } from "./view";

/*
  The check the signing loop awaits right before each transaction
  (sign-loop.ts `freshCheck`): the page's own check run again, then, on Base
  Sepolia, the pools left out. A reason stops signing before the wallet is
  asked; so does a failed read (the loop turns a rejection into a stop).
*/

/**
 * `recheckGate`: the page's check, read again. Anything but "ok" stops ("waiting for …" or "held: …").
 * `poolCheck`: Base Sepolia's left-out pools, read again; its reason stops too.
 * Undefined when the page gave neither, so the loop skips the step.
 */
export function freshCheckFor(
  recheckGate: (() => Promise<ContestGate>) | undefined,
  poolCheck: (() => Promise<string | null>) | undefined,
): (() => Promise<string | null>) | undefined {
  if (!recheckGate && !poolCheck) return undefined;
  return async () => {
    if (recheckGate) {
      const why = gateStopReason(await recheckGate());
      if (why) return why;
    }
    return poolCheck ? poolCheck() : null;
  };
}
