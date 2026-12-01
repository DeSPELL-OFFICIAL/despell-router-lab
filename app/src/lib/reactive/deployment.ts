import type { Platform } from "./platform";

/** The platform's contracts on the testnets; null until they are deployed. */
export const PLATFORM: Platform | null = null;

/**
 * Set only in a build for a local fork of Base Sepolia: one line every screen shows first, saying what is simulated
 * there (no Reactive network on a fork). Null on the site.
 */
export const REHEARSAL: string | null = null;
