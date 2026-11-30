/*
  A small JSON-RPC client for the same-block check. One endpoint, a timeout on
  the whole exchange (body included), and a cap on the response size. It never
  retries on its own: the caller decides whether a failed read ends the check.
*/

export type Fetch = typeof fetch;

export type RpcOptions = {
  readonly url: string;
  readonly fetch?: Fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_CHARS = 4 * 1024 * 1024;

/**
  Error text nodes give when they do not have the state of the block asked for: a
  future block ("block not found"), or state pruned away by a non-archive node.
*/
const BLOCK_UNAVAILABLE =
  /block not found|header not found|unknown block|missing trie node|no state found|state (?:is )?not available|historical state|pruned|state already discarded|not available for block|block .* not (?:found|available)/iu;

export function isBlockUnavailable(message: string): boolean {
  return BLOCK_UNAVAILABLE.test(message);
}

export class RpcError extends Error {
  readonly blockUnavailable: boolean;
  /** The node answered with a JSON-RPC error (as opposed to a transport failure). */
  readonly fromNode: boolean;
  constructor(message: string, fromNode: boolean) {
    super(message.slice(0, 300));
    this.name = "RpcError";
    this.fromNode = fromNode;
    this.blockUnavailable = fromNode && isBlockUnavailable(message);
  }
}

let nextId = 1;

export async function rpcCall<T = unknown>(options: RpcOptions, method: string, params: readonly unknown[]): Promise<T> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const doFetch = options.fetch ?? fetch;
  let text: string;
  try {
    const response = await doFetch(options.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
      redirect: "error",
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new RpcError(`HTTP ${response.status}`, false);
    text = await response.text();
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw new RpcError(signal.aborted ? "timeout" : "request failed", false);
  }
  if (text.length > MAX_RESPONSE_CHARS) throw new RpcError("response too large", false);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RpcError("response is not JSON", false);
  }
  if (!body || typeof body !== "object") throw new RpcError("response is not an object", false);
  const record = body as { result?: unknown; error?: unknown };
  if (record.error !== undefined && record.error !== null) {
    const message =
      typeof record.error === "object" && record.error !== null && typeof (record.error as { message?: unknown }).message === "string"
        ? (record.error as { message: string }).message
        : "RPC error";
    throw new RpcError(message, true);
  }
  if (!("result" in record)) throw new RpcError("response has no result", false);
  return record.result as T;
}

export function blockTag(blockNumber: bigint): `0x${string}` {
  return `0x${blockNumber.toString(16)}`;
}
