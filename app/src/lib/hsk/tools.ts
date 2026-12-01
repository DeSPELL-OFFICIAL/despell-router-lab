import { randomBytes } from "node:crypto";
import {
  createHskTools,
  createStateSigner,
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
  type StateSigner,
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
    HSK_STATE_SECRET                   signs the state the tools hand back (32+ characters; several comma
                                       separated to rotate: the first signs, all verify). It moves no money.
                                       On Vercel without it the tools refuse (state_secret_missing); on a
                                       local machine a random secret per process is used instead.

  Relay mode fails closed: without a deployed settlement escrow (its TOKEN()
  read from the chain) every HSP call is refused rather than simulated. A
  failed read is tried again on the next call, never kept.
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

function refusingHsp(reason: string, error = "hsp_not_configured"): HspClient {
  const refuse = async () => ({ ok: false as const, error, message: reason });
  return { mode: "live", routerAddress: refuse, createOrder: refuse, prepare: refuse, finalize: refuse, submit: refuse, status: refuse };
}

/**
  The relay client, built on first use once the settlement escrow's TOKEN() has been read from the chain. A failed
  read is not kept: the next call reads again, so a cold-start RPC timeout or an escrow deployed later does not leave
  HSP off for the life of the process.
*/
function lazyRelayHsp(config: { url: string; secret: string; escrow: Address | null; chainId: number; rpc: { url: string } | null }): HspClient {
  let client: HspClient | null = null;
  async function get(): Promise<HspClient> {
    if (client) return client;
    const deployment = config.rpc && config.escrow ? await readDeployment(config.rpc, config.escrow, config.chainId) : null;
    // Not read is not missing: the next call reads again.
    if (deployment?.status === "unknown") return refusingHsp("The settlement network could not be read just now. Try again in a moment.", "settlement_unread");
    if (!deployment || deployment.status !== "deployed" || !config.escrow) {
      return refusingHsp("HSP relay mode needs the settlement escrow deployed and its RPC set.");
    }
    try {
      client = createRelayHspClient({
        url: config.url,
        secret: config.secret,
        escrow: config.escrow,
        chainId: config.chainId,
        token: deployment.token,
        decimals: deployment.decimals,
      });
      return client;
    } catch {
      return refusingHsp("HSP relay mode needs an https relay URL and a shared secret of 32 characters or more.");
    }
  }
  return {
    mode: "live",
    routerAddress: async () => (await get()).routerAddress(),
    createOrder: async (input) => (await get()).createOrder(input),
    prepare: async (known, payer) => (await get()).prepare(known, payer),
    finalize: async (known, signature, confirmed) => (await get()).finalize(known, signature, confirmed),
    submit: async (known, confirmed) => (await get()).submit(known, confirmed),
    status: async (known, refresh) => (await get()).status(known, refresh),
  };
}

/**
  The state signer. Every instance of a deployment must use the same secret, so state signed by one is read by the
  next: on Vercel it must come from the environment, and without it the tools refuse. Off Vercel (a local machine,
  one process) a random secret is fine.
*/
export function stateSigner(env: Env = process.env): StateSigner | null {
  const secrets = (env.HSK_STATE_SECRET ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (secrets.length > 0) {
    try {
      return createStateSigner(secrets);
    } catch {
      return null;
    }
  }
  return env.VERCEL ? null : createStateSigner([randomBytes(32).toString("hex")]);
}

export function buildHskTools(env: Env = process.env): HskTools {
  const settlementChainId = Number(env.HSK_SETTLEMENT_CHAIN_ID) || SIMULATED_SETTLEMENT.chainId;
  const settlementRpcUrl = env.HSK_SETTLEMENT_RPC_URL?.trim();
  const settlementRpc = settlementRpcUrl && /^https?:\/\//u.test(settlementRpcUrl) ? { url: settlementRpcUrl } : null;
  const settlementEscrow = address(env.HSK_SETTLEMENT_ESCROW);

  let hsp: HspClient;
  if (env.HSK_HSP_MODE?.trim() === "relay") {
    hsp = lazyRelayHsp({
      url: env.HSK_RELAY_URL?.trim() ?? "",
      secret: env.HSK_RELAY_SHARED_SECRET?.trim() ?? "",
      escrow: settlementEscrow,
      chainId: settlementChainId,
      rpc: settlementRpc,
    });
  } else {
    hsp = createSimulatedHspClient({ routerAddress: address(env.HSK_ROUTER_ADDRESS) ?? undefined, payTo: settlementEscrow ?? undefined });
  }

  return createHskTools({
    baseRpc: { url: url(env.BASE_RPC_URL, DEFAULT_BASE_RPC_URL) },
    hsp,
    settlement: { chainId: settlementChainId, rpc: settlementRpc, escrow: settlementEscrow },
    record177: { rpc: { url: url(env.HSK_177_RPC_URL, DEFAULT_HSK_RPC_URL) }, escrow: address(env.HSK_177_ESCROW) },
    ttlSeconds: ttlSeconds(env.HSK_COMMITMENT_TTL_SECONDS),
    state: stateSigner(env),
    market: { vendorOptions: { lifiApiKey: env.LIFI_API_KEY?.trim() || undefined } },
  });
}

let tools: HskTools | null = null;

/** One tool runner per server process. It holds no flow state: that travels in the signed `state` of each call. */
export function hskTools(): HskTools {
  tools ??= buildHskTools();
  return tools;
}

export function runHskTool(name: string, args: unknown): Promise<ToolAnswer> {
  return hskTools().run(name, args);
}
