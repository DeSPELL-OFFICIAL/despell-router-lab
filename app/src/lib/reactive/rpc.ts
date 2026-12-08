/*
  The public nodes the page and its server read from. All allow any origin.
  Reads go to the first that answers; logs need nodes with wide ranges.
*/

/** State at the latest block, and eth_simulateV1. */
export const READ_RPCS: readonly string[] = ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"];
/** Logs: at most this many blocks a request on the first; the second takes far more. The first also reports milliseconds. */
export const LOG_RPCS: readonly string[] = ["https://base-sepolia-rpc.publicnode.com", "https://base-sepolia.gateway.tenderly.co"];
export const LOG_WINDOW = 49_000n;
/** For ranges of days. */
export const WIDE_LOG_RPC = "https://base-sepolia.gateway.tenderly.co";
export const WIDE_LOG_WINDOW = 1_900_000n;
/** State some blocks back, for replaying a reverted call. */
export const PAST_RPCS: readonly string[] = ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com", "https://base-sepolia.gateway.tenderly.co"];

export const LASNA_RPCS: readonly string[] = ["https://lasna-rpc.rnk.dev/"];
export const LASNA_LOG_WINDOW = 29_000n;

/** The explorer's log index, for the history only: never for a route, a mark or whether a pool is open. Null: none. */
export const LOG_INDEX: string | null = "https://base-sepolia.blockscout.com/api";
