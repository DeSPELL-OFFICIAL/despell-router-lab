import { createConfig, http } from "wagmi";
import { base, baseSepolia, giwaSepolia, hashkey } from "wagmi/chains";
import { injected } from "wagmi/connectors";

/*
  Browser wallets only: wallets that announce themselves (EIP-6963) plus the
  plain injected provider as a fallback. No WalletConnect, no hosted wallet
  SDKs, so the app ships no third-party wallet code and needs no project id.

  Reads (quotes, balances, simulations, receipts) go to each chain's public
  RPC; transactions go through the user's wallet.
*/

/*
  Base and HashKey Chain are for /hsk: the swap card on Base and the verdict
  record on HashKey Chain (177) are sent from the person's wallet.
*/
export const LAB_CHAINS = [baseSepolia, giwaSepolia, base, hashkey] as const;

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
    },
  });
}

declare module "wagmi" {
  interface Register {
    config: ReturnType<typeof makeWagmiConfig>;
  }
}
