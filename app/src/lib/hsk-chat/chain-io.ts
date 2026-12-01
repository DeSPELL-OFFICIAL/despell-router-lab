import type { Mined, SendIo, Slot, WalletTx } from "./settle-steps";
import type { Hex } from "./types";

/*
  What sending from a card reads of the chain, over a viem client. The wallet
  is handed the call as it is.

  A transaction replaced in the wallet is found by its sender and nonce, also
  when it was replaced after the first wait had ended: viem looks the nonce up
  where the node can, and where it cannot, the block the nonce was used in is
  found from the sender's nonce at earlier blocks.
*/

type Receipt = { transactionHash: Hex; status: "success" | "reverted" };
type Tx = { hash: Hex; from: Hex; to: Hex | null; input: Hex; value: bigint; nonce: number };

/** The parts of a viem public client used here. */
export type ChainClient = {
  chain?: { id: number };
  getBlockNumber: () => Promise<bigint>;
  getTransaction: (a: { hash: Hex }) => Promise<Tx>;
  getTransactionReceipt: (a: { hash: Hex }) => Promise<Receipt>;
  getTransactionCount: (a: { address: Hex; blockNumber?: bigint }) => Promise<number>;
  getBlock: (a: { blockNumber: bigint; includeTransactions: true }) => Promise<{ transactions: readonly Tx[] }>;
  waitForTransactionReceipt: (a: { hash: Hex; timeout: number; replacement?: { from: Hex; nonce: number } }) => Promise<Receipt>;
};

const lower = (v: string) => v.toLowerCase();
const minedOf = (r: Receipt): Mined => ({ hash: r.transactionHash, status: r.status });

/** The transaction that used the slot's nonce, mined since it was sent; null while the nonce is unused. */
async function minedInSlot(client: ChainClient, slot: Slot): Promise<Mined | null> {
  const used = async (blockNumber: bigint) => (await client.getTransactionCount({ address: slot.from, blockNumber })) > slot.nonce;
  let high = await client.getBlockNumber();
  if (!(await used(high))) return null;
  let low = slot.since;
  if (low > high) return null;
  // The first block from `low` on after which the nonce was used.
  while (low < high) {
    const middle = low + (high - low) / 2n;
    if (await used(middle)) high = middle;
    else low = middle + 1n;
  }
  const block = await client.getBlock({ blockNumber: high, includeTransactions: true });
  const tx = block.transactions.find((t) => lower(t.from) === lower(slot.from) && t.nonce === slot.nonce);
  return tx ? minedOf(await client.getTransactionReceipt({ hash: tx.hash })) : null;
}

export function chainIo(client: ChainClient | undefined, wallet: (tx: WalletTx) => Promise<Hex>): Pick<SendIo, "block" | "send" | "slot" | "wait" | "transaction"> {
  const need = () => {
    if (!client) throw new Error("There is no connection to that network.");
    return client;
  };
  return {
    block: () => need().getBlockNumber(),
    send: async (tx) => {
      // The network the call was checked and simulated on is the one it is sent on.
      if (need().chain?.id !== tx.chainId) throw new Error("The call was checked on another network. Nothing was sent.");
      return wallet(tx);
    },
    slot: async (hash, since) => {
      const t = await need().getTransaction({ hash });
      return { from: t.from, nonce: t.nonce, since };
    },
    wait: async (hash, timeout, slot) => {
      const c = need();
      try {
        return minedOf(await c.waitForTransactionReceipt({ hash, timeout, ...(slot ? { replacement: { from: slot.from, nonce: slot.nonce } } : {}) }));
      } catch (e) {
        const mined = slot ? await minedInSlot(c, slot) : null;
        if (mined) return mined;
        throw e;
      }
    },
    transaction: async (hash) => {
      const t = await need().getTransaction({ hash });
      return { to: t.to, data: t.input, value: t.value };
    },
  };
}
