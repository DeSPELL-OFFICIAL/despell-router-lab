import { getAddress } from "viem";
import type { Platform } from "./platform";

/**
 * The platform's contracts on the testnets, deployed 2026-12-02 from contracts commit 031e6d3. Written out by hand so
 * the browser does not load the whole record; deployment.test.ts holds every value to the record the deployment wrote
 * (reactive/deployments/platform-base-sepolia.json).
 */
export const PLATFORM: Platform | null = {
  hook: getAddress("0x00eb66e1030562ca0825ec0208778b0cc2822000"),
  guard: getAddress("0xb59b9cf900e7fbd693a78ef493f918f01837d368"),
  guardedSwap: getAddress("0x7857fb081df93fb59c62e8bc782d75362760eb46"),
  tester: getAddress("0x9f4f02cef2fd82754f4a3655b7b7092b5b1816c4"),
  tank: getAddress("0xdd58cbb0d0b65f5115f14d958e0838543a59f64f"),
  reflex: getAddress("0xe12796f87eb19a575e90e77254ee487928afef8f"),
  /** OpenFeeHook's deployment block on Base Sepolia, and PoolReflexV2's on Lasna. */
  fromBlock: 66_281_055n,
  lasnaFromBlock: 9_740_902n,
};

/**
 * Set only in a build for a local fork of Base Sepolia: one line every screen shows first, saying what is simulated
 * there (no Reactive network on a fork). Null on the site.
 */
export const REHEARSAL: string | null = null;
