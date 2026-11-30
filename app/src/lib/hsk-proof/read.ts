/*
  Reads the proof page's lines from the chains (server only, read only).
  A read that fails is "not_read", never a success. One report is reused for
  a minute so page views do not become RPC calls one for one; a report with a
  failed read is reused for ten seconds only.
*/
import { BASE_CHAIN_ID, DEFAULT_BASE_RPC_URL, DEFAULT_HSK_RPC_URL, HSK_CHAIN_ID, rpcCall, RpcError, type Fetch } from "@despell-lab/hsk";
import { encodeEventTopics, getAddress, type Address } from "viem";
import { EVENTS, judge, proof, type ProofFile, type ProofRow, type Receipt } from "./proof";

export type RowState = "success" | "failed" | "mismatch" | "pending" | "not_found" | "not_read";

export type RowReport = { state: RowState; what: string | null; block: number | null; at: string | null; from: Address | null };

export type ContractReport = {
  /** Null: not read. */
  hasCode: boolean | null;
  sourceVerified: boolean | null;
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
  if (file.settlement && env.HSK_SETTLEMENT_RPC_URL?.trim()) urls[file.settlement.chainId] = env.HSK_SETTLEMENT_RPC_URL.trim();
  return urls;
}

const NOT_READ: RowReport = { state: "not_read", what: null, block: null, at: null, from: null };
const TIMEOUT_MS = 6_000;
const BLOCKSCOUT = "https://hsk.blockscout.com/api/v2/addresses";
const RECORDED = encodeEventTopics({ abi: EVENTS, eventName: "Recorded" })[0];

export async function readProof(deps: { env?: Env; fetch?: Fetch; now?: () => Date; file?: ProofFile; retryMs?: number } = {}): Promise<ProofReport> {
  const file = deps.file ?? proof;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const urls = rpcUrls(deps.env ?? process.env, file);

  /** One retry, and only when the node gave no answer (a JSON-RPC error is an answer). */
  async function call<T>(chainId: number, method: string, params: readonly unknown[]): Promise<T> {
    const options = { url: urls[chainId], fetch: fetchImpl, timeoutMs: TIMEOUT_MS };
    if (!options.url) throw new RpcError("no RPC for this chain", false);
    try {
      return await rpcCall<T>(options, method, params);
    } catch (error) {
      if (error instanceof RpcError && error.fromNode) throw error;
      await new Promise((resolve) => setTimeout(resolve, deps.retryMs ?? 400));
      return rpcCall<T>(options, method, params);
    }
  }

  // A node on another chain could answer for the same hash, so its chain id is read before anything else is believed.
  const chainOk = new Map<number, Promise<boolean>>();
  const onChain = (chainId: number): Promise<boolean> => {
    let ok = chainOk.get(chainId);
    if (!ok) {
      ok = call<string>(chainId, "eth_chainId", []).then(
        (id) => typeof id === "string" && Number(id) === chainId,
        () => false,
      );
      chainOk.set(chainId, ok);
    }
    return ok;
  };

  async function readRow(row: ProofRow): Promise<RowReport> {
    try {
      if (!(await onChain(row.chainId))) return NOT_READ;
      const receipt = await call<Receipt | null>(row.chainId, "eth_getTransactionReceipt", [row.tx]);
      if (!receipt) {
        const tx = await call<unknown>(row.chainId, "eth_getTransactionByHash", [row.tx]);
        return { ...NOT_READ, state: tx ? "pending" : "not_found" };
      }
      const judged = judge(file, row, receipt);
      const block = await call<{ timestamp?: string } | null>(row.chainId, "eth_getBlockByNumber", [receipt.blockNumber, false]).catch(() => null);
      const at = block?.timestamp ? new Date(Number(block.timestamp) * 1000).toISOString() : null;
      return { state: judged.state, what: judged.what, block: Number(receipt.blockNumber), at, from: getAddress(receipt.from) };
    } catch {
      return NOT_READ;
    }
  }

  async function readContract(): Promise<ContractReport> {
    const { address } = file.record;
    const [hasCode, sourceVerified, records] = await Promise.all([
      onChain(HSK_CHAIN_ID)
        .then((ok) => (ok ? call<string>(HSK_CHAIN_ID, "eth_getCode", [address, "latest"]) : null))
        .then((code) => (typeof code === "string" ? code.length > 2 : null))
        .catch(() => null),
      readVerified(address, fetchImpl),
      readRecords(address, fetchImpl),
    ]);
    return { hasCode, sourceVerified, records };
  }

  const [reports, contract] = await Promise.all([Promise.all(file.rows.map(readRow)), readContract()]);
  const rows = Object.fromEntries(file.rows.map((row, i) => [rowKey(row), reports[i]]));
  const complete = reports.every((r) => r.state !== "not_read" && (r.block === null || r.at !== null)) && Object.values(contract).every((v) => v !== null);
  return { readAt: now().toISOString(), rows, contract, complete };
}

async function blockscout(path: string, fetchImpl: Fetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(`${BLOCKSCOUT}/${path}`, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.ok ? ((await res.json()) as Record<string, unknown> | null) : null;
  } catch {
    return null;
  }
}

const same = (value: unknown, address: Address) => typeof value === "string" && value.toLowerCase() === address.toLowerCase();

/** Blockscout's own answer on whether the contract's source is verified. Null when it did not answer. */
async function readVerified(address: Address, fetchImpl: Fetch): Promise<boolean | null> {
  const body = await blockscout(address, fetchImpl);
  return body && same(body.hash, address) && typeof body.is_verified === "boolean" ? body.is_verified : null;
}

/** Recorded events as Blockscout indexed them: the public 177 RPC only serves a few thousand blocks of logs at a time. */
async function readRecords(address: Address, fetchImpl: Fetch): Promise<ContractReport["records"]> {
  const body = await blockscout(`${address}/logs?topic=${RECORDED}`, fetchImpl);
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
