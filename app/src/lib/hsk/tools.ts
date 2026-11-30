import {
  createHskTools,
  createRelayHspClient,
  createSimulatedHspClient,
  DEFAULT_BASE_RPC_URL,
  DEFAULT_HSK_RPC_URL,
  HSK_TOOLS,
  readDeployment,
  SIMULATED_SETTLEMENT,
  ttlSeconds,
  type HskTools,
  type HspClient,
  type ToolAnswer,
} from "@despell-lab/hsk";
import { getAddress, isAddress, type Address } from "viem";

/*
  The HSK tools as this server runs them (server only). Settings come from the
  environment; none of them is a key that can move money:

    BASE_RPC_URL                       Base mainnet RPC for the same-block check
    HSK_HSP_MODE=relay                 use the seller's relay VM; anything else is simulated HSP
    HSK_RELAY_URL, HSK_RELAY_SHARED_SECRET
    HSK_SETTLEMENT_CHAIN_ID, HSK_SETTLEMENT_RPC_URL, HSK_SETTLEMENT_ESCROW
    HSK_177_RPC_URL, HSK_177_ESCROW
    HSK_ROUTER_ADDRESS                 shown as the router in simulated mode (public address)
    HSK_COMMITMENT_TTL_SECONDS
    LIFI_API_KEY                       optional, raises LI.FI's keyless limit

  Relay mode fails closed: without a deployed settlement escrow (its TOKEN()
  read from the chain) every HSP call is refused rather than simulated.
*/

export { HSK_TOOLS };

type Env = Readonly<Record<string, string | undefined>>;

function address(value: string | undefined): Address | null {
  const v = value?.trim();
  return v && isAddress(v, { strict: false }) ? getAddress(v) : null;
}

function url(value: string | undefined, fallback: string): string {
  const v = value?.trim();
  return v && /^https?:\/\//u.test(v) ? v : fallback;
}

function refusingHsp(reason: string): HspClient {
  const refuse = async () => ({ ok: false as const, error: "hsp_not_configured", message: reason });
  return { mode: "live", routerAddress: refuse, createOrder: refuse, prepare: refuse, finalize: refuse, submit: refuse, status: refuse };
}

export async function buildHskTools(env: Env = process.env): Promise<HskTools> {
  const settlementChainId = Number(env.HSK_SETTLEMENT_CHAIN_ID) || SIMULATED_SETTLEMENT.chainId;
  const settlementRpcUrl = env.HSK_SETTLEMENT_RPC_URL?.trim();
  const settlementRpc = settlementRpcUrl && /^https?:\/\//u.test(settlementRpcUrl) ? { url: settlementRpcUrl } : null;
  const settlementEscrow = address(env.HSK_SETTLEMENT_ESCROW);

  let hsp: HspClient;
  if (env.HSK_HSP_MODE?.trim() === "relay") {
    const relayUrl = env.HSK_RELAY_URL?.trim() ?? "";
    const secret = env.HSK_RELAY_SHARED_SECRET?.trim() ?? "";
    const deployment = settlementRpc ? await readDeployment(settlementRpc, settlementEscrow, settlementChainId) : null;
    if (!deployment || deployment.status !== "deployed" || !settlementEscrow) {
      hsp = refusingHsp("HSP relay mode needs the settlement escrow deployed and its RPC set.");
    } else {
      try {
        hsp = createRelayHspClient({ url: relayUrl, secret, escrow: settlementEscrow, chainId: settlementChainId, token: deployment.token });
      } catch {
        hsp = refusingHsp("HSP relay mode needs an https relay URL and a shared secret of 32 characters or more.");
      }
    }
  } else {
    hsp = createSimulatedHspClient({ routerAddress: address(env.HSK_ROUTER_ADDRESS) ?? undefined, payTo: settlementEscrow ?? undefined });
  }

  return createHskTools({
    baseRpc: { url: url(env.BASE_RPC_URL, DEFAULT_BASE_RPC_URL) },
    hsp,
    settlement: { chainId: settlementChainId, rpc: settlementRpc, escrow: settlementEscrow },
    record177: { rpc: { url: url(env.HSK_177_RPC_URL, DEFAULT_HSK_RPC_URL) }, escrow: address(env.HSK_177_ESCROW) },
    ttlSeconds: ttlSeconds(env.HSK_COMMITMENT_TTL_SECONDS),
    market: { vendorOptions: { lifiApiKey: env.LIFI_API_KEY?.trim() || undefined } },
  });
}

let tools: Promise<HskTools> | null = null;

/** One tool runner per server process (its memory holds commitments and simulated payments). */
export function hskTools(): Promise<HskTools> {
  tools ??= buildHskTools().catch((error) => {
    tools = null;
    throw error;
  });
  return tools;
}

export async function runHskTool(name: string, args: unknown): Promise<ToolAnswer> {
  return (await hskTools()).run(name, args);
}
