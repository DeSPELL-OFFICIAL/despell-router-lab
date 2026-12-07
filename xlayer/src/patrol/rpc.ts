// The little JSON-RPC the patrol needs, and the two ways a call can fail.
//
// A reverted call is an answer: that one field is "not read" (null), and the change detector raises `stale` for it.
// Anything else (HTTP error, an RPC error that is not a revert, a missing result) means the chain was not read at
// all; the patrol stops and the platform holds the trade (`rpc_unavailable` on the server).

export type Hex = `0x${string}`;
export type JsonRpc = (method: string, params: readonly unknown[]) => Promise<unknown>;
/** keccak256 of hex bytes (node: `createHash("keccak-256")`, the app: viem's `keccak256`). */
export type Keccak256 = (data: Hex) => Hex;

/** The chain could not be read. */
export class RpcUnavailable extends Error {
  override name = "RpcUnavailable";
}

/** The call reverted (JSON-RPC error code 3, or a message that says so). */
export class CallReverted extends Error {
  override name = "CallReverted";
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export function httpJsonRpc(url: string, fetchFn: Fetch = fetch as unknown as Fetch): JsonRpc {
  let id = 0;
  return async (method, params) => {
    let body: { result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      if (!response.ok) throw new RpcUnavailable(`${method}: HTTP ${response.status}`);
      body = (await response.json()) as typeof body;
    } catch (error) {
      if (error instanceof RpcUnavailable) throw error;
      throw new RpcUnavailable(`${method}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (body.error) {
      const message = typeof body.error.message === "string" ? body.error.message : "error";
      if (body.error.code === 3 || /revert/iu.test(message)) throw new CallReverted(`${method}: ${message}`);
      throw new RpcUnavailable(`${method}: ${message}`);
    }
    if (body.result === undefined || body.result === null) throw new RpcUnavailable(`${method}: no result`);
    return body.result;
  };
}

export function toHexQuantity(value: bigint | number): Hex {
  return `0x${BigInt(value).toString(16)}`;
}

/** A hex string result, or RpcUnavailable. */
export function hexResult(value: unknown, method: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/u.test(value)) throw new RpcUnavailable(`${method}: not hex`);
  return value.toLowerCase() as Hex;
}

/** `eth_call` at a block: the returned hex, or null when the call reverted. Other failures throw RpcUnavailable. */
export async function callOrNull(rpc: JsonRpc, call: Record<string, unknown>, block: Hex, overrides?: Record<string, unknown>): Promise<Hex | null> {
  try {
    const params: unknown[] = overrides ? [call, block, overrides] : [call, block];
    return hexResult(await rpc("eth_call", params), "eth_call");
  } catch (error) {
    if (error instanceof CallReverted) return null;
    throw error;
  }
}

/** The n-th 32-byte word of returned data, or null when it is not there. */
export function wordOf(data: Hex | null, index = 0): bigint | null {
  if (data === null) return null;
  const slice = data.slice(2 + index * 64, 2 + (index + 1) * 64);
  return slice.length === 64 ? BigInt(`0x${slice}`) : null;
}

/** A returned word as an address, or null when its top 12 bytes are not zero. */
export function addressOf(word: bigint | null): Hex | null {
  if (word === null || word >> 160n !== 0n) return null;
  return `0x${word.toString(16).padStart(40, "0")}`;
}

/** ABI word for an address or an unsigned integer. */
export function abiWord(value: bigint | string): string {
  const big = typeof value === "string" ? BigInt(value) : value;
  return big.toString(16).padStart(64, "0");
}
