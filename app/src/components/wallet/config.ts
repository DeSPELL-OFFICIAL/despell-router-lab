import { createConfig, fallback, http } from "wagmi";
import { arbitrum, base, baseSepolia, bsc, giwaSepolia, hashkey, mainnet, sepolia, xLayer } from "wagmi/chains";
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

/*
  The other mainnets /cmc's buy card signs on (Base is above): it buys a
  tokenized stock with USDC on the wrapper's own chain (lib/cmc-buy/chains.ts,
  which reads and simulates on its own RPC list). Kept out of LAB_CHAINS,
  because that list is also the networks an /hsk send card may target.
*/
export const CMC_BUY_CHAINS = [mainnet, bsc, arbitrum, xLayer] as const;

/** Every network the wallet connection knows. */
export const WALLET_CHAINS = [...LAB_CHAINS, ...CMC_BUY_CHAINS] as const;

export function makeWagmiConfig() {
  return createConfig({
    chains: WALLET_CHAINS,
    connectors: [injected()],
    multiInjectedProviderDiscovery: true,
    ssr: true,
    transports: {
      [baseSepolia.id]: http(),
      [giwaSepolia.id]: http(),
      [base.id]: http(),
      [hashkey.id]: http(),
      [sepolia.id]: fallback([http("https://ethereum-sepolia-rpc.publicnode.com"), http()]),
      [mainnet.id]: fallback([http("https://ethereum-rpc.publicnode.com"), http()]),
      [bsc.id]: http(),
      [arbitrum.id]: http(),
      [xLayer.id]: http(),
    },
  });
}

declare module "wagmi" {
  interface Register {
    config: ReturnType<typeof makeWagmiConfig>;
  }
}
