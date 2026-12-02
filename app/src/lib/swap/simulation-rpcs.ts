import { BaseError, createPublicClient, http, HttpRequestError, type PublicClient } from "viem";
import { xLayer } from "viem/chains";
import { X_LAYER_ID, type SwapChain } from "./chains";

/*
  Where the card quotes and simulates. On X Layer these are not the RPCs the
  rest of the page reads (wallet/config.ts): X Layer's own RPCs refuse
  eth_simulateV1, so quotes and simulations go to public RPCs that serve it,
  and everything else (balances, allowance, receipts, nonces) stays on X
  Layer's own. With both on dRPC, the page's receipt polling ran dRPC into
  HTTP 429, the simulation before a transaction fell over to rpc.xlayer.tech,
  which refused it, and the card stopped (2026-12-02).

  Candidates are chainlist's X Layer RPCs (X Layer's docs list none). Measured
  2026-12-02 with the card's own simulation (approve + swap of 0.05 USD₮0 from
  the test wallet, viem simulateCalls with asset changes) and a CORS preflight
  from a page: the three below pass. rpc.xlayer.tech, xlayerrpc.okx.com and
  196.rpc.thirdweb.com refuse eth_simulateV1 (-32601), api.blockvectra.com
  keeps it off its public endpoint, rpc.ankr.com/xlayer and
  xlayer.blockpi.network need a key, lb.routeme.sh answered with its rate
  limit, endpoints.omniatech.io was down (521).
*/
export const X_LAYER_SIMULATION_RPCS = [
  "https://xlayer.drpc.org",
  "https://xlayer-mainnet.rpc.sentio.xyz",
  // Answers browsers only: its firewall turns away requests without a browser's user agent.
  "https://rpc.nodeflare.app/xlayer/public",
] as const;

/** How long to wait before asking a rate-limited RPC again. After the last wait the next RPC is asked. */
export const RATE_LIMIT_WAITS_MS = [400, 1000] as const;

let xLayerClients: readonly PublicClient[] | undefined;

/**
 * The clients a simulation runs on, in order: on X Layer only the RPCs that serve eth_simulateV1, never the page's own;
 * elsewhere the page's client. Null until the page has a client.
 */
export function simulationClients(chain: SwapChain, page: PublicClient | undefined): readonly PublicClient[] | null {
  if (chain.id !== X_LAYER_ID) return page ? [page] : null;
  // No retries inside viem: a rate limit waits in onSimulationRpcs, any other failure moves to the next RPC at once.
  xLayerClients ??= X_LAYER_SIMULATION_RPCS.map((url) => createPublicClient({ chain: xLayer, transport: http(url, { retryCount: 0 }) }) as PublicClient);
  return xLayerClients;
}

/**
 * The clients a quote runs on, in order. A quote is a plain call, so on X Layer the page's own client answers it last,
 * when every simulation RPC failed: the card then shows the quote and why its simulation could not run, rather than
 * waiting on a quote.
 */
export function quoteClients(chain: SwapChain, page: PublicClient | undefined): readonly PublicClient[] | null {
  const sim = simulationClients(chain, page);
  return chain.id === X_LAYER_ID && sim && page ? [...sim, page] : sim;
}

/** HTTP 429, or a JSON-RPC rate-limit code (429, -32005 limit exceeded, -32007 request limit). */
export function isRateLimited(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk((e) => (e instanceof HttpRequestError && e.status === 429) || [429, -32005, -32007].includes((e as { code?: unknown }).code as number)) !== null
  );
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `read` whole on the first client; when that RPC fails, runs it again from the start on the next one, so a quote
 * or a simulation never mixes two providers' blocks. A rate limit first waits and asks the same RPC again
 * (RATE_LIMIT_WAITS_MS). Only viem's errors count as an RPC failing: the card's own errors (above the cap, no route)
 * are thrown at once. When every client has failed, the last error is thrown.
 */
export async function onSimulationRpcs<T>(clients: readonly PublicClient[], read: (client: PublicClient) => Promise<T>, sleep: (ms: number) => Promise<void> = pause): Promise<T> {
  let last: unknown = new Error("no RPC to quote or simulate on");
  for (const client of clients) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read(client);
      } catch (error) {
        if (!(error instanceof BaseError)) throw error;
        last = error;
        if (!isRateLimited(error) || attempt >= RATE_LIMIT_WAITS_MS.length) break;
        await sleep(RATE_LIMIT_WAITS_MS[attempt]);
      }
    }
  }
  throw last;
}
