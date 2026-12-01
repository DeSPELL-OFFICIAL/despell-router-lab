import { TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex } from "viem";
import { readBoard } from "@/lib/reactive/board";
import { lasnaClient, logClient, pastClient, readClient } from "@/lib/reactive/clients";
import type { Plan } from "@/lib/reactive/plan";
import type { Platform } from "@/lib/reactive/platform";
import { readPoolTrace, type TraceSource } from "@/lib/reactive/pool-trace";
import { readOwnerPool, readParams } from "@/lib/reactive/reads";
import { readRevert } from "@/lib/reactive/revert-read";
import { LASNA_LOG_WINDOW, LOG_WINDOW } from "@/lib/reactive/rpc";
import { isOurs, type ChainReads, type TxRead } from "./tools";

/*
  The tools' reads on the server: the same public nodes and the same read
  functions as the page (lib/reactive), so the chat says what the page shows.
*/

const logsOf = (client: typeof logClient): TraceSource["base"]["getLogs"] => (q) =>
  client.request({ method: "eth_getLogs", params: [{ address: q.address, topics: q.topics, fromBlock: `0x${q.fromBlock.toString(16)}`, toBlock: `0x${q.toBlock.toString(16)}` }] } as never) as never;

const traceSource: TraceSource = {
  base: { getLogs: logsOf(logClient), head: () => logClient.getBlockNumber({ cacheTime: 0 }), window: LOG_WINDOW },
  lasna: { getLogs: logsOf(lasnaClient) as never, head: () => lasnaClient.getBlockNumber({ cacheTime: 0 }), window: LASNA_LOG_WINDOW },
};

async function readTx(hash: Hex, platform: Platform): Promise<TxRead> {
  let tx;
  try {
    tx = await pastClient.getTransaction({ hash });
  } catch (error) {
    if (error instanceof TransactionNotFoundError) return { found: false };
    throw error;
  }
  let receipt;
  try {
    receipt = await readClient.getTransactionReceipt({ hash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return { found: true, from: tx.from, to: tx.to, status: "pending", block: null, gasSpent: null, verdict: null };
    throw error;
  }
  const gasSpent = receipt.gasUsed * receipt.effectiveGasPrice + ((receipt as { l1Fee?: bigint | null }).l1Fee ?? 0n);
  if (receipt.status === "success") return { found: true, from: tx.from, to: tx.to, status: "success", block: receipt.blockNumber, gasSpent, verdict: null };
  // The transaction itself, replayed on the blocks around it: the same reading the swap card makes (revert-read.ts).
  const plan = { account: tx.from, steps: [{ kind: "act", tx: { to: tx.to, data: tx.input, value: tx.value } }] } as unknown as Plan;
  // Replayed only when it went to the platform: a hash of anything else costs the nodes nothing more.
  const verdict = isOurs(platform, tx.to) ? await readRevert({ past: pastClient, logs: logClient }, platform, plan, 0, hash) : null;
  return { found: true, from: tx.from, to: tx.to, status: "reverted", block: receipt.blockNumber, gasSpent, verdict };
}

export function chainReads(platform: Platform): ChainReads {
  return {
    board: (amountIn) => readBoard(readClient, platform, amountIn),
    params: () => readParams(readClient, platform),
    owner: (pool, trial) => readOwnerPool(readClient, platform, { id: pool.id, key: pool.key }, trial),
    trace: (poolId) => readPoolTrace(traceSource, platform, poolId),
    tx: readTx,
  };
}
