import { LIFI_DIAMOND, USDC } from "@despell-lab/cmc";
import { getAddress, type Address, type Chain, type Hex } from "viem";
import { arbitrum, base, bsc, mainnet, xLayer } from "viem/chains";

/*
  The mainnets the /cmc buy card can sign on: five of the EVM chains the
  wrapper ranking quotes (Ethereum, BNB Smart Chain, Base, Arbitrum and
  X Layer). Rows on the others (Polygon, Optimism, Avalanche, Ink,
  HyperEVM) keep only the DeSpell link. Each lists the only two contracts a buy touches (its
  USDC, and LI.FI's Diamond as the approval spender and swap target, both
  from the cmc package) and the public RPCs the card reads and simulates on.

  Every RPC below answered eth_simulateV1 with a browser Origin header when
  measured on 2026-12-03; X Layer's own RPC refuses it ("rpc method is not
  whitelisted"), so X Layer uses two third-party ones. They see the buyer's
  address and the transactions being simulated, as any RPC does. The list
  is tried in order (viem fallback), so one rate-limited RPC is skipped.
*/

export type BuyChain = {
  id: BuyChainId;
  chain: Chain;
  name: string;
  /** Explorer base URL, no trailing slash. */
  explorer: string;
  rpcs: readonly string[];
  usdc: { address: Address; decimals: number };
  /** LI.FI's Diamond: the approval's spender and the swap's target. */
  spender: Address;
};

const RPCS: Record<number, readonly string[]> = {
  1: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"],
  56: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com", "https://1rpc.io/bnb"],
  8453: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://1rpc.io/base"],
  42161: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  196: ["https://xlayer.drpc.org", "https://xlayer-mainnet.rpc.sentio.xyz"],
};

const NAMES: Record<number, string> = { 1: "Ethereum", 56: "BNB Smart Chain", 8453: "Base", 42161: "Arbitrum", 196: "X Layer" };

/** The viem chains for the buy card; wallet/config.ts registers them with the wallet too. */
export const BUY_VIEM_CHAINS = [mainnet, bsc, base, arbitrum, xLayer] as const;
export type BuyChainId = (typeof BUY_VIEM_CHAINS)[number]["id"];

export const BUY_CHAINS: Readonly<Record<number, BuyChain>> = Object.fromEntries(
  BUY_VIEM_CHAINS.map((chain): [number, BuyChain] => {
    const usdc = USDC[chain.id];
    const spender = LIFI_DIAMOND[chain.id];
    const rpcs = RPCS[chain.id];
    if (!usdc || !spender || !rpcs) throw new Error(`buy chain ${chain.id} is missing its USDC, LI.FI Diamond or RPCs`);
    return [
      chain.id,
      {
        id: chain.id,
        chain,
        name: NAMES[chain.id] ?? chain.name,
        explorer: chain.blockExplorers.default.url.replace(/\/$/u, ""),
        rpcs,
        usdc: { address: getAddress(usdc.address), decimals: usdc.decimals },
        spender: getAddress(spender),
      },
    ];
  }),
);

export const buyChain = (id: number): BuyChain | null => BUY_CHAINS[id] ?? null;

export const buyTxUrl = (chain: BuyChain, hash: Hex) => `${chain.explorer}/tx/${hash}`;
