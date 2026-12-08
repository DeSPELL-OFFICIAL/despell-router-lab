import { createPublicClient, erc20Abi, fallback, http, type Address, type PublicClient } from "viem";
import type { BuyChain } from "./chains";
import type { BuyWallet } from "./plan";

/*
  The buy card's own reads, on the chain's RPC list (chains.ts) rather than
  the wallet's: the balances and allowance a plan is built from, and the
  wrapper balance shown after a buy.
*/

/** One client per chain, reused by every card on the page. */
const clients = new Map<number, PublicClient>();

export function buyClient(chain: BuyChain): PublicClient {
  let client = clients.get(chain.id);
  if (!client) {
    client = createPublicClient({
      chain: chain.chain,
      transport: fallback(chain.rpcs.map((url) => http(url, { timeout: 15_000, retryCount: 1 }))),
    }) as PublicClient;
    clients.set(chain.id, client);
  }
  return client;
}

export type BuyWalletRead = BuyWallet & {
  /** Native coin, for gas. */
  nativeBalance: bigint;
  /** The wrapper the card buys. */
  tokenBalance: bigint;
};

export async function readBuyWallet(client: PublicClient, chain: BuyChain, token: Address, account: Address): Promise<BuyWalletRead> {
  const [usdcBalance, allowance, tokenBalance, nativeBalance] = await Promise.all([
    client.readContract({ address: chain.usdc.address, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
    client.readContract({ address: chain.usdc.address, abi: erc20Abi, functionName: "allowance", args: [account, chain.spender] }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
    client.getBalance({ address: account }),
  ]);
  return { account, usdcBalance, allowance, tokenBalance, nativeBalance };
}
