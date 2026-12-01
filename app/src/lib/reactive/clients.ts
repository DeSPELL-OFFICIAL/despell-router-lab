import { createPublicClient, defineChain, fallback, http, type PublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import { LASNA_ID } from "./platform";
import { LASNA_RPCS, LOG_RPCS, PAST_RPCS, READ_RPCS, WIDE_LOG_RPC } from "./rpc";

/* The page's own read clients: several public nodes, each with a time limit. The wallet only signs and sends. */

const TIMEOUT_MS = 8_000;
const nodes = (urls: readonly string[]) => fallback(urls.map((url) => http(url, { timeout: TIMEOUT_MS, retryCount: 0 })), { retryCount: 1, retryDelay: 300 });

const onBase = (urls: readonly string[]) => createPublicClient({ chain: baseSepolia, transport: nodes(urls), pollingInterval: 1_000 }) as unknown as PublicClient;

export const readClient = onBase(READ_RPCS);
export const logClient = onBase(LOG_RPCS);
export const wideLogClient = onBase([WIDE_LOG_RPC]);
export const pastClient = onBase(PAST_RPCS);

const lasna = defineChain({ id: LASNA_ID, name: "Reactive Lasna", nativeCurrency: { name: "lREACT", symbol: "lREACT", decimals: 18 }, rpcUrls: { default: { http: [...LASNA_RPCS] } } });
export const lasnaClient = createPublicClient({ chain: lasna, transport: nodes(LASNA_RPCS) }) as unknown as PublicClient;
