import { createConfig, fallback, http } from "wagmi";
import { base, baseSepolia, giwaSepolia, hashkey, sepolia } from "wagmi/chains";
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
  and settlement on Sepolia, HSP QA's network.
*/
export const LAB_CHAINS = [baseSepolia, giwaSepolia, base, hashkey, sepolia] as const;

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
    },
  });
}

declare module "wagmi" {
  interface Register {
    config: ReturnType<typeof makeWagmiConfig>;
  }
}
