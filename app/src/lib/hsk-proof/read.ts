/*
  Reads the proof page's lines from the chains (server only, read only).
  A read that fails is "not_read", never a success. A transaction in a block is
  never "pending": when its node serves no receipt, other public nodes of that
  chain are asked, and if none does either the line says so, without a verdict.
  One report is reused for a minute so page views do not become RPC calls one
  for one; a report with a line still to be read, mined or found is reused for
  ten seconds only.
*/
import { BASE_CHAIN_ID, DEFAULT_BASE_RPC_URL, DEFAULT_HSK_RPC_URL, HSK_CHAIN_ID, rpcCall, RpcError, type Fetch } from "@despell-lab/hsk";
import { encodeEventTopics, getAddress, isAddress, type Address } from "viem";
import { EVENTS, judge, proof, type ProofFile, type ProofRow, type Receipt } from "./proof";

export type RowState = "success" | "failed" | "mismatch" | "pending" | "no_receipt" | "not_found" | "not_read";

export type RowReport = { state: RowState; what: string | null; block: number | null; at: string | null; from: Address | null };

export type ContractReport = {
  /** Null: not read. */
  hasCode: boolean | null;
  /** Blockscout's answer; the name only when the source is verified. Null: not read. */
  source: { verified: boolean; name: string | null } | null;
  /** Recorded events from any buyer (`more`: the explorer has further pages). Null: not read. */
  records: { count: number; more: boolean } | null;
};

export type ProofReport = { readAt: string; rows: Record<string, RowReport>; contract: ContractReport; complete: boolean };

export const rowKey = (row: ProofRow): string => `${row.chainId}:${row.tx}:${row.kind}`;

type Env = Readonly<Record<string, string | undefined>>;

function rpcUrls(env: Env, file: ProofFile): Record<number, string> {
  const url = (value: string | undefined, fallback: string) => (value?.trim() && /^https?:\/\//u.test(value.trim()) ? value.trim() : fallback);
  const urls: Record<number, string> = {
    [BASE_CHAIN_ID]: url(env.BASE_RPC_URL, DEFAULT_BASE_RPC_URL),
    [HSK_CHAIN_ID]: url(env.HSK_177_RPC_URL, DEFAULT_HSK_RPC_URL),
  };
  if (file.settlement) urls[file.settlement.chainId] = url(env.HSK_SETTLEMENT_RPC_URL, SETTLEMENT_RPC[file.settlement.chainId] ?? "");
  return urls;
}

const NOT_READ: RowReport = { state: "not_read", what: null, block: null, at: null, from: null };
/** One read of the page: whatever has not answered by then is "not read". */
const DEADLINE_MS = 8_000;
const CALL_TIMEOUT_MS = 3_000;
/** Waits before the second and third try. Every call is a read, so any error may be retried (public nodes rate-limit with a JSON-RPC error). */
const RETRY_WAITS_MS = [400, 1_200];
/** Public defaults for settlement networks; another network needs HSK_SETTLEMENT_RPC_URL. */
const SETTLEMENT_RPC: Readonly<Record<number, string>> = { 11155111: "https://ethereum-sepolia-rpc.publicnode.com" };
/**
  Public nodes asked for a receipt that the line's node did not serve although the
  transaction is in a block (seen on Sepolia, 2026-12-04: one node knew the block,
  another had no receipt). A chain without one here asks its own node once more.
*/
const SECOND_RPC: Readonly<Record<number, readonly string[]>> = {
  11155111: ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.gateway.tenderly.co"],
};
/** The same node written another way (case, a trailing slash). */
function sameNode(a: string, b: string | undefined): boolean {
  const norm = (u: string) => u.trim().toLowerCase().replace(/\/+$/u, "");
  return b !== undefined && norm(a) === norm(b);
}
const BLOCKSCOUT = "https://hsk.blockscout.com/api/v2/addresses";
const RECORDED = encodeEventTopics({ abi: EVENTS, eventName: "Recorded" })[0];

export async function readProof(deps: { env?: Env; fetch?: Fetch; now?: () => Date; file?: ProofFile; retryWaitsMs?: readonly number[]; deadlineMs?: number } = {}): Promise<ProofReport> {
  const file = deps.file ?? proof;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const urls = rpcUrls(deps.env ?? process.env, file);

  const waits = deps.retryWaitsMs ?? RETRY_WAITS_MS;
  const deadline = AbortSignal.timeout(deps.deadlineMs ?? DEADLINE_MS);

  const call = <T>(chainId: number, method: string, params: readonly unknown[]): Promise<T> => callAt<T>(urls[chainId], method, params);

  async function callAt<T>(url: string | undefined, method: string, params: readonly unknown[]): Promise<T> {
    if (!url) throw new RpcError("no RPC for this chain", false);
    const options = { url, fetch: fetchImpl, timeoutMs: CALL_TIMEOUT_MS, signal: deadline };
    for (let attempt = 0; ; attempt++) {
      try {
        return await rpcCall<T>(options, method, params);
      } catch (error) {
        if (attempt >= waits.length || deadline.aborted) throw error;
        // Spread the retries, so lines refused together do not come back together.
        await new Promise((resolve) => setTimeout(resolve, waits[attempt] * (0.5 + Math.random())));
      }
    }
  }

  // A node on another chain could answer for the same hash, so its chain id is read before anything else is believed.
  const chainOk = new Map<string, Promise<boolean>>();
  const nodeOn = (url: string | undefined, chainId: number): Promise<boolean> => {
    const key = `${chainId} ${url ?? ""}`;
    let ok = chainOk.get(key);
    if (!ok) {
      ok = callAt<string>(url, "eth_chainId", []).then(
        (id) => typeof id === "string" && Number(id) === chainId,
        () => false,
      );
      chainOk.set(key, ok);
    }
    return ok;
  };
  const onChain = (chainId: number): Promise<boolean> => nodeOn(urls[chainId], chainId);

  /**
    The receipt of a transaction in block `inBlock` from another node of its chain, with that node.
    "none": a node of this chain answered that it has none. Null: no node gave an answer to believe.
  */
  async function receiptElsewhere(row: ProofRow, inBlock: number): Promise<{ receipt: Receipt; url: string } | "none" | null> {
    const own = urls[row.chainId];
    const others = (SECOND_RPC[row.chainId] ?? []).filter((u) => !sameNode(u, own));
    let none = false;
    for (const url of others.length ? others : [own]) {
      try {
        if (!url || !(await nodeOn(url, row.chainId))) continue;
        const receipt = await callAt<Receipt | null>(url, "eth_getTransactionReceipt", [row.tx]);
        if (!receipt) none = true;
        // Another transaction's receipt, or one in another block than the line's node said, is not this answer.
        else if (receipt.transactionHash?.toLowerCase() === row.tx && Number(receipt.blockNumber) === inBlock) return { receipt, url };
      } catch {
        // This node did not answer; the next one may.
      }
    }
    return none ? "none" : null;
  }

  async function readRow(row: ProofRow): Promise<RowReport> {
    try {
      if (!(await onChain(row.chainId))) return NOT_READ;
      let url = urls[row.chainId];
      let receipt = await callAt<Receipt | null>(url, "eth_getTransactionReceipt", [row.tx]);
      if (!receipt) {
        const tx = await callAt<{ hash?: unknown; blockNumber?: unknown; from?: unknown } | null>(url, "eth_getTransactionByHash", [row.tx]);
        if (!tx) return { ...NOT_READ, state: "not_found" };
        if (typeof tx.hash !== "string" || !/^0x[0-9a-f]{64}$/iu.test(tx.hash)) return NOT_READ;
        if (tx.hash.toLowerCase() !== row.tx) return { ...NOT_READ, state: "mismatch", what: "The node answered with another transaction." };
        const inBlock = typeof tx.blockNumber === "string" && /^0x[0-9a-f]+$/iu.test(tx.blockNumber) ? Number(tx.blockNumber) : null;
        if (inBlock === null) return { ...NOT_READ, state: "pending" };
        const found = await receiptElsewhere(row, inBlock);
        if (found === null) return NOT_READ;
        if (found === "none") {
          const from = typeof tx.from === "string" && isAddress(tx.from, { strict: false }) ? getAddress(tx.from) : null;
          return { state: "no_receipt", what: "In a block, but the nodes asked served no receipt for it, so whether it succeeded is not read.", block: inBlock, at: null, from };
        }
        ({ receipt, url } = found);
      }
      const judged = judge(file, row, receipt);
      if (judged.state === "not_read") return { ...NOT_READ, what: judged.what };
      const block = await callAt<{ timestamp?: string } | null>(url, "eth_getBlockByNumber", [receipt.blockNumber, false]).catch(() => null);
      const at = block?.timestamp ? new Date(Number(block.timestamp) * 1000).toISOString() : null;
      return { state: judged.state, what: judged.what, block: Number(receipt.blockNumber), at, from: getAddress(receipt.from) };
    } catch {
      return NOT_READ;
    }
  }

  async function readContract(): Promise<ContractReport> {
    const { address } = file.record;
    const [hasCode, source, records] = await Promise.all([
      onChain(HSK_CHAIN_ID)
        .then((ok) => (ok ? call<string>(HSK_CHAIN_ID, "eth_getCode", [address, "latest"]) : null))
        .then((code) => (typeof code === "string" ? code.length > 2 : null))
        .catch(() => null),
      readSource(address, fetchImpl, deadline),
      readRecords(address, fetchImpl, deadline),
    ]);
    return { hasCode, source, records };
  }

  const [reports, contract] = await Promise.all([Promise.all(file.rows.map(readRow)), readContract()]);
  const rows = Object.fromEntries(file.rows.map((row, i) => [rowKey(row), reports[i]]));
  // A hash not found may be a node that is behind, so it is read again soon, like a failed read.
  const complete = reports.every((r) => r.at !== null) && Object.values(contract).every((v) => v !== null);
  return { readAt: now().toISOString(), rows, contract, complete };
}

async function blockscout(path: string, fetchImpl: Fetch, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(`${BLOCKSCOUT}/${path}`, { cache: "no-store", redirect: "error", signal });
    return res.ok ? ((await res.json()) as Record<string, unknown> | null) : null;
  } catch {
    return null;
  }
}

const same = (value: unknown, address: Address) => typeof value === "string" && value.toLowerCase() === address.toLowerCase();

/** Blockscout's own answer on whether the contract's source is verified. Null when it did not answer. */
async function readSource(address: Address, fetchImpl: Fetch, signal: AbortSignal): Promise<ContractReport["source"]> {
  const body = await blockscout(address, fetchImpl, signal);
  if (!body || !same(body.hash, address) || typeof body.is_verified !== "boolean") return null;
  return { verified: body.is_verified, name: body.is_verified && typeof body.name === "string" ? body.name : null };
}

/** Recorded events as Blockscout indexed them: the public 177 RPC only serves a few thousand blocks of logs at a time. */
async function readRecords(address: Address, fetchImpl: Fetch, signal: AbortSignal): Promise<ContractReport["records"]> {
  const body = await blockscout(`${address}/logs?topic=${RECORDED}`, fetchImpl, signal);
  if (!body || !Array.isArray(body.items)) return null;
  const items = body.items as { address?: { hash?: unknown }; topics?: unknown }[];
  const count = items.filter((l) => same(l?.address?.hash, address) && Array.isArray(l.topics) && l.topics[0] === RECORDED).length;
  return { count, more: Boolean(body.next_page_params) };
}

const FRESH_MS = 60_000;
const RETRY_MS = 10_000;

export function createProofCache(load: () => Promise<ProofReport> = () => readProof(), now: () => number = Date.now) {
  let entry: { report: Promise<ProofReport>; until: number } | null = null;
  return function get(): Promise<ProofReport> {
    if (entry && now() < entry.until) return entry.report;
    const current = { report: load(), until: now() + FRESH_MS };
    entry = current;
    current.report.then(
      (r) => {
        current.until = now() + (r.complete ? FRESH_MS : RETRY_MS);
      },
      () => {
        if (entry === current) entry = null;
      },
    );
    return current.report;
  };
}

export const proofReport = createProofCache();
