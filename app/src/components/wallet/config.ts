import { createConfig, fallback, http } from "wagmi";
import { base, baseSepolia, giwaSepolia, hashkey, sepolia, xLayer } from "wagmi/chains";
import { injected } from "wagmi/connectors";

/*
  Browser wallets only: wallets that announce themselves (EIP-6963) plus the
  plain injected provider as a fallback. No WalletConnect, no hosted wallet
  SDKs, so the app ships no third-party wallet code and needs no project id.

  Reads (quotes, balances, simulations, receipts) go to each chain's public
  RPC; transactions go through the user's wallet.
*/

/*
  Base, HashKey Chain and Ethereum Sepolia are for /hsk: the swap card on Base,
  the verdict record on HashKey Chain (177), and the HSP payment's signature
  and settlement on Sepolia, HSP QA's network. X Layer (196) is for /xlayer's
  mainnet swap card.
*/
export const LAB_CHAINS = [baseSepolia, giwaSepolia, base, hashkey, sepolia, xLayer] as const;

/**
 * X Layer reads. The card simulates every transaction with eth_simulateV1, which X Layer's own RPCs (rpc.xlayer.tech,
 * xlayerrpc.okx.com) refuse ("rpc method is not whitelisted", 2026-12-02) and dRPC's public X Layer endpoint serves.
 * All reads go to dRPC so a quote, its block and the simulation at that block come from one provider; the official
 * RPC takes over when dRPC fails, where a simulation then fails and the card stays closed.
 */
export const X_LAYER_RPCS = ["https://xlayer.drpc.org", "https://rpc.xlayer.tech"] as const;

export function makeWagmiConfig() {
  return createConfig({
    chains: LAB_CHAINS,
    connectors: [injected()],
    multiInjectedProviderDiscovery: true,
    ssr: true,
    transports: {
      [baseSepolia.id]: http(),
      [giwaSepolia.id]: http(),
      [base.id]: http(),
      [hashkey.id]: http(),
      [sepolia.id]: fallback([http("https://ethereum-sepolia-rpc.publicnode.com"), http()]),
      [xLayer.id]: fallback(X_LAYER_RPCS.map((url) => http(url))),
    },
  });
}

declare module "wagmi" {
  interface Register {
    config: ReturnType<typeof makeWagmiConfig>;
  }
}
