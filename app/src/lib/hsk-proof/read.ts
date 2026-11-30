/*
  Reads the proof page's lines from the chains (server only, read only).
  A read that fails is "not_read", never a success. One report is reused for
  a minute so page views do not become RPC calls one for one; a report with a
  line still to be read, mined or found is reused for ten seconds only.
*/
import { BASE_CHAIN_ID, DEFAULT_BASE_RPC_URL, DEFAULT_HSK_RPC_URL, HSK_CHAIN_ID, rpcCall, RpcError, type Fetch } from "@despell-lab/hsk";
import { encodeEventTopics, getAddress, type Address } from "viem";
import { EVENTS, judge, proof, type ProofFile, type ProofRow, type Receipt } from "./proof";

export type RowState = "success" | "failed" | "mismatch" | "pending" | "not_found" | "not_read";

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
const BLOCKSCOUT = "https://hsk.blockscout.com/api/v2/addresses";
const RECORDED = encodeEventTopics({ abi: EVENTS, eventName: "Recorded" })[0];

export async function readProof(deps: { env?: Env; fetch?: Fetch; now?: () => Date; file?: ProofFile; retryWaitsMs?: readonly number[]; deadlineMs?: number } = {}): Promise<ProofReport> {
  const file = deps.file ?? proof;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const urls = rpcUrls(deps.env ?? process.env, file);

  const waits = deps.retryWaitsMs ?? RETRY_WAITS_MS;
  const deadline = AbortSignal.timeout(deps.deadlineMs ?? DEADLINE_MS);

  async function call<T>(chainId: number, method: string, params: readonly unknown[]): Promise<T> {
    const options = { url: urls[chainId], fetch: fetchImpl, timeoutMs: CALL_TIMEOUT_MS, signal: deadline };
    if (!options.url) throw new RpcError("no RPC for this chain", false);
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
      if (judged.state === "not_read") return { ...NOT_READ, what: judged.what };
      const block = await call<{ timestamp?: string } | null>(row.chainId, "eth_getBlockByNumber", [receipt.blockNumber, false]).catch(() => null);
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
