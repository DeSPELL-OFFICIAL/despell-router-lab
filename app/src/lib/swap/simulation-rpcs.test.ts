import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BaseError, createPublicClient, encodeFunctionResult, http, HttpRequestError, MethodNotFoundRpcError, RpcRequestError, type PublicClient } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { X_LAYER_RPCS } from "@/components/wallet/config";
import { quoterV2Abi } from "./abi";
import { BASE_SEPOLIA, X_LAYER_SWAP } from "./chains";
import { readQuote } from "./read";
import { isRateLimited, onSimulationRpcs, quoteClients, RATE_LIMIT_WAITS_MS, simulationClients, X_LAYER_SIMULATION_RPCS } from "./simulation-rpcs";

/*
  Where the X Layer card quotes and simulates, and what happens when one of
  those RPCs is rate limited or refuses. On 2026-12-02 dRPC answered 429, the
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

  it("quotes on the same RPCs, then on the page's client last (a quote is a plain call)", () => {
    expect(quoteClients(X_LAYER_SWAP, pageClient)?.map(urlOf)).toEqual([...X_LAYER_SIMULATION_RPCS, "page"]);
    expect(quoteClients(X_LAYER_SWAP, undefined)?.map(urlOf)).toEqual([...X_LAYER_SIMULATION_RPCS]);
  });

  it("shares no RPC with the page's own X Layer reads, and never simulates on X Layer's own RPCs", () => {
    expect(X_LAYER_RPCS).toEqual(["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com"]);
    expect(X_LAYER_SIMULATION_RPCS.filter((url) => (X_LAYER_RPCS as readonly string[]).includes(url))).toEqual([]);
  });

  it("leaves other chains on the page's client", () => {
    expect(simulationClients(BASE_SEPOLIA, pageClient)).toEqual([pageClient]);
    expect(quoteClients(BASE_SEPOLIA, pageClient)).toEqual([pageClient]);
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

  it("is not a refusal, another HTTP status, or a plain error", () => {
    expect(isRateLimited(http403())).toBe(false);
    expect(isRateLimited(refused())).toBe(false);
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
        return "quote";
      },
      r.sleep,
    );
    expect(out).toBe("quote");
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

  it("throws the card's own errors at once, without asking another RPC", async () => {
    const r = recorder();
    const cap = new Error("21 USD₮0 is above the X Layer limit of 20 USD₮0");
    await expect(
      onSimulationRpcs(
        [clientA, clientB],
        async (c) => {
          r.asked.push(nameOf(c));
          throw cap;
        },
        r.sleep,
      ),
    ).rejects.toBe(cap);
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
describe("a quote when the first RPC answers HTTP 429", () => {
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
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status === 200 ? { jsonrpc: "2.0", id, ...(body as object) } : body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { methods, client: createPublicClient({ transport: http(url, { retryCount: 0 }) }) as PublicClient };
  }

  it("waits, asks again, then quotes on the next RPC at that RPC's own block", async () => {
    const limited = await serve(() => ({ status: 429, body: { jsonrpc: "2.0", id: 1, error: { code: -32005, message: "rate limited" } } }));
    const quoted = await serve((method) => {
      if (method === "eth_blockNumber") return { status: 200, body: { result: "0x49ddc4a" } };
      if (method === "eth_call") {
        return { status: 200, body: { result: encodeFunctionResult({ abi: quoterV2Abi, functionName: "quoteExactInputSingle", result: [11_557_285_722_720_993n, 1n, 1, 87_051n] }) } };
      }
      return { status: 200, body: { error: { code: -32601, message: "not here" } } };
    });
    const r = recorder();
    const q = await onSimulationRpcs([limited.client, quoted.client], (c) => readQuote(c, X_LAYER_SWAP, 1_000_000n), r.sleep);
    expect(q).toMatchObject({ chainId: 196, expectedOut: 11_557_285_722_720_993n, block: 77_454_410n });
    expect(limited.methods).toEqual(["eth_blockNumber", "eth_blockNumber", "eth_blockNumber"]);
    expect(quoted.methods).toEqual(["eth_blockNumber", "eth_call"]);
    expect(r.slept).toEqual([...RATE_LIMIT_WAITS_MS]);
  });
});
