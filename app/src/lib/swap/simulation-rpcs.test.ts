import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BaseError, createPublicClient, http, HttpRequestError, MethodNotFoundRpcError, RpcRequestError, type PublicClient } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { X_LAYER_RPCS } from "@/components/wallet/config";
import { BASE_SEPOLIA, X_LAYER_SWAP } from "./chains";
import { isRateLimited, onSimulationRpcs, RATE_LIMIT_WAITS_MS, simulationClients, X_LAYER_SIMULATION_RPCS } from "./simulation-rpcs";

/*
  Where the X Layer card simulates, and what happens when one of those RPCs
  is rate limited or refuses. On 2026-12-02 dRPC answered 429, the
  simulation fell over to rpc.xlayer.tech, which refuses eth_simulateV1, and
  the card stopped before the swap.
*/

const URL_ = "https://example.invalid";
const http429 = () => new HttpRequestError({ url: URL_, status: 429, body: { method: "eth_blockNumber" } });
const http403 = () => new HttpRequestError({ url: URL_, status: 403, body: { method: "eth_simulateV1" } });
const refused = () => new MethodNotFoundRpcError(new Error("rpc method is not whitelisted"));

/** Stand-ins for clients: onSimulationRpcs only hands them back to `read`. */
const clientA = { name: "A" } as unknown as PublicClient;
const clientB = { name: "B" } as unknown as PublicClient;
const nameOf = (c: PublicClient) => (c as unknown as { name: string }).name;

function recorder() {
  const asked: string[] = [];
  const slept: number[] = [];
  return { asked, slept, sleep: async (ms: number) => void slept.push(ms) };
}

const pageClient = { name: "page" } as unknown as PublicClient;
const urlOf = (c: PublicClient) => (c === pageClient ? "page" : (c.transport as { url?: string }).url);

describe("X Layer simulation RPCs", () => {
  it("simulates only on the RPCs measured to serve eth_simulateV1, in order, never on the page's client", () => {
    const clients = simulationClients(X_LAYER_SWAP, pageClient);
    expect(clients?.map(urlOf)).toEqual([...X_LAYER_SIMULATION_RPCS]);
    expect(clients?.every((c) => c.chain?.id === 196)).toBe(true);
    expect(simulationClients(X_LAYER_SWAP, undefined)).toBe(clients);
  });

  it("shares no RPC with the page's own X Layer reads, and never simulates on X Layer's own RPCs", () => {
    expect(X_LAYER_RPCS).toEqual(["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com"]);
    expect(X_LAYER_SIMULATION_RPCS.filter((url) => (X_LAYER_RPCS as readonly string[]).includes(url))).toEqual([]);
  });

  it("leaves other chains on the page's client", () => {
    expect(simulationClients(BASE_SEPOLIA, pageClient)).toEqual([pageClient]);
    expect(simulationClients(BASE_SEPOLIA, undefined)).toBeNull();
  });
});

describe("isRateLimited", () => {
  it("is HTTP 429 or a JSON-RPC rate-limit code, also wrapped in another viem error", () => {
    expect(isRateLimited(http429())).toBe(true);
    expect(isRateLimited(new BaseError("Quote failed.", { cause: http429() }))).toBe(true);
    for (const code of [429, -32005, -32007]) {
      expect(isRateLimited(new RpcRequestError({ url: URL_, body: {}, error: { code, message: "slow down" } }))).toBe(true);
    }
  });

  it("is HTTP 429 whatever JSON-RPC code its body carries (viem throws that as RpcRequestError with the status)", () => {
    for (const code of [-32000, -32603, 26]) {
      const limited = new RpcRequestError({ url: URL_, body: {}, error: { code, message: "too many requests" }, status: 429 });
      expect(isRateLimited(limited)).toBe(true);
      expect(isRateLimited(new BaseError("Simulation failed.", { cause: limited }))).toBe(true);
    }
  });

  it("is not a refusal, another HTTP status, or a plain error", () => {
    expect(isRateLimited(http403())).toBe(false);
    expect(isRateLimited(refused())).toBe(false);
    expect(isRateLimited(new RpcRequestError({ url: URL_, body: {}, error: { code: -32601, message: "rpc method is not whitelisted" }, status: 403 }))).toBe(false);
    expect(isRateLimited(new Error("429"))).toBe(false);
  });
});

describe("onSimulationRpcs", () => {
  it("waits and asks a rate-limited RPC again, and stays on it when it answers", async () => {
    const r = recorder();
    let calls = 0;
    const out = await onSimulationRpcs(
      [clientA, clientB],
      async (c) => {
        r.asked.push(nameOf(c));
        if (++calls === 1) throw http429();
        return "simulated on A";
      },
      r.sleep,
    );
    expect(out).toBe("simulated on A");
    expect(r.asked).toEqual(["A", "A"]);
    expect(r.slept).toEqual([RATE_LIMIT_WAITS_MS[0]]);
  });

  it("moves to the next RPC after the waits run out", async () => {
    const r = recorder();
    const out = await onSimulationRpcs(
      [clientA, clientB],
      async (c) => {
        r.asked.push(nameOf(c));
        if (c === clientA) throw http429();
        return "simulated on B";
      },
      r.sleep,
    );
    expect(out).toBe("simulated on B");
    expect(r.asked).toEqual(["A", "A", "A", "B"]);
    expect(r.slept).toEqual([...RATE_LIMIT_WAITS_MS]);
  });

  it("moves on at once when an RPC refuses or fails another way", async () => {
    for (const failure of [refused, http403]) {
      const r = recorder();
      const out = await onSimulationRpcs(
        [clientA, clientB],
        async (c) => {
          r.asked.push(nameOf(c));
          if (c === clientA) throw failure();
          return "B";
        },
        r.sleep,
      );
      expect(out).toBe("B");
      expect(r.asked).toEqual(["A", "B"]);
      expect(r.slept).toEqual([]);
    }
  });

  it("throws errors that are not viem's at once, without asking another RPC", async () => {
    const r = recorder();
    const notViem = new Error("step 3 has no decoder");
    await expect(
      onSimulationRpcs(
        [clientA, clientB],
        async (c) => {
          r.asked.push(nameOf(c));
          throw notViem;
        },
        r.sleep,
      ),
    ).rejects.toBe(notViem);
    expect(r.asked).toEqual(["A"]);
  });

  it("throws the last RPC's error when every one failed", async () => {
    const r = recorder();
    const last = refused();
    await expect(
      onSimulationRpcs(
        [clientA, clientB],
        async (c) => {
          r.asked.push(nameOf(c));
          throw c === clientA ? http429() : last;
        },
        r.sleep,
      ),
    ).rejects.toBe(last);
    expect(r.asked).toEqual(["A", "A", "A", "B"]);
  });
});

// Real HTTP and viem's own transport, so the 429 is the error viem actually throws for it.
describe("onSimulationRpcs over real HTTP", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function serve(answer: (method: string) => { status: number; body: unknown }) {
    const methods: string[] = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const { id, method } = JSON.parse(raw) as { id: number; method: string };
        methods.push(method);
        const { status, body } = answer(method);
        res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
        res.end(typeof body === "string" ? body : JSON.stringify(status === 200 ? { jsonrpc: "2.0", id, ...(body as object) } : body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { methods, client: createPublicClient({ transport: http(url, { retryCount: 0 }) }) as PublicClient };
  }

  // Two reads on one RPC, as a simulation makes them: the block, then the call that RPC answers at that block.
  const read = async (c: PublicClient) => ({ block: await c.getBlockNumber(), gasPrice: await c.getGasPrice() });
  const answers = (method: string) =>
    method === "eth_blockNumber"
      ? { status: 200, body: { result: "0x49ddc4a" } }
      : method === "eth_gasPrice"
        ? { status: 200, body: { result: "0x5f5e100" } }
        : { status: 200, body: { error: { code: -32601, message: "not here" } } };

  // HTTP 429 with a JSON-RPC body (viem: RpcRequestError, status 429), with another code in it, and with a plain body
  // (viem: HttpRequestError).
  it.each([
    ["-32005 in the body", { jsonrpc: "2.0", id: 1, error: { code: -32005, message: "rate limited" } }],
    ["-32000 in the body", { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "too many requests" } }],
    ["a plain body", "Too Many Requests"],
  ])("waits on HTTP 429 with %s, asks again, then runs the whole read on the next RPC", async (_, body) => {
    const limited = await serve(() => ({ status: 429, body }));
    const next = await serve(answers);
    const r = recorder();
    expect(await onSimulationRpcs([limited.client, next.client], read, r.sleep)).toEqual({ block: 77_454_410n, gasPrice: 100_000_000n });
    expect(limited.methods).toEqual(["eth_blockNumber", "eth_blockNumber", "eth_blockNumber"]);
    expect(next.methods).toEqual(["eth_blockNumber", "eth_gasPrice"]);
    expect(r.slept).toEqual([...RATE_LIMIT_WAITS_MS]);
  });

  it("moves on at once from X Layer's own refusal (HTTP 403, -32601)", async () => {
    const refusing = await serve(() => ({ status: 403, body: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "rpc method is not whitelisted" } } }));
    const next = await serve(answers);
    const r = recorder();
    expect(await onSimulationRpcs([refusing.client, next.client], read, r.sleep)).toEqual({ block: 77_454_410n, gasPrice: 100_000_000n });
    expect(refusing.methods).toEqual(["eth_blockNumber"]);
    expect(r.slept).toEqual([]);
  });
});
