import { createConfig, fallback, http } from "wagmi";
import { arbitrum, base, baseSepolia, bsc, giwaSepolia, hashkey, mainnet, sepolia, xLayer } from "wagmi/chains";
import { injected } from "wagmi/connectors";

/*
  Browser wallets only: wallets that announce themselves (EIP-6963) plus the
  plain injected provider as a fallback. No WalletConnect, no hosted wallet
  SDKs, so the app ships no third-party wallet code and needs no project id.

  Reads (quotes, balances, simulations, receipts) go to each chain's public
  RPC, except X Layer's simulations (lib/swap/simulation-rpcs.ts);
  transactions go through the user's wallet.
*/

/*
  Base, HashKey Chain and Ethereum Sepolia are for /hsk: the swap card on Base,
  the verdict record on HashKey Chain (177), and the HSP payment's signature
  and settlement on Sepolia, HSP QA's network. LAB_CHAINS is also the list
  /hsk's chat cards may send on and move a wallet to (hsk-chat/cards.tsx), so
  X Layer is not in it.
*/
export const LAB_CHAINS = [baseSepolia, giwaSepolia, base, hashkey, sepolia] as const;

/*
  The other mainnets /cmc's buy card signs on (Base is in LAB_CHAINS, X Layer
  in WALLET_CHAINS for /xlayer): it buys a tokenized stock with USDC on the
  wrapper's own chain (lib/cmc-buy/chains.ts, which reads and simulates on its
  own RPC list). Kept out of LAB_CHAINS, because that list is also the
  networks an /hsk send card may target.
*/
export const CMC_BUY_CHAINS = [mainnet, bsc, arbitrum] as const;

/**
 * Every chain the wallet connection knows: LAB_CHAINS, X Layer (196) for /xlayer's mainnet swap card (and /cmc's
 * buy card), and CMC_BUY_CHAINS.
 */
export const WALLET_CHAINS = [...LAB_CHAINS, xLayer, ...CMC_BUY_CHAINS] as const;

/**
 * X Layer reads the page makes itself: quotes, balances, allowance, receipts, nonces. X Layer's own RPCs. They refuse
 * eth_simulateV1 ("rpc method is not whitelisted", 2026-12-02), so the swap card simulates elsewhere
 * (lib/swap/simulation-rpcs.ts); keeping this polling off those public RPCs leaves their rate limits to the simulations.
 */
export const X_LAYER_RPCS = ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com"] as const;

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
      [xLayer.id]: fallback(X_LAYER_RPCS.map((url) => http(url))),
      [mainnet.id]: fallback([http("https://ethereum-rpc.publicnode.com"), http()]),
      [bsc.id]: http(),
      [arbitrum.id]: http(),
    },
  });
}

declare module "wagmi" {
  interface Register {
    config: ReturnType<typeof makeWagmiConfig>;
  }
}
