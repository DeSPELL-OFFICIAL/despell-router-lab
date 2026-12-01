/*
  A stand-in for HSP's MCP server, for tests and local runs only (never on the
  relay server), so that they never call the real one.

  Real, as HSP QA sent them on 2026-12-01 (test/fixtures/hsp-qa-2026-12-01.json):
  the eight tools' input schemas and the get_chain_config answer. The answers of
  the other seven tools are still in the shapes of the HSP Seoul guide and the
  Cart Mandate documentation: no real order has been opened yet.

  It speaks Streamable HTTP by hand (initialize with a session id, JSON or SSE
  answers, 404 for a stale session) and checks each call against the tool's
  input schema the way an MCP server does (-32602 for unknown or missing
  arguments).

    node hsk/relay/fake-hsp.ts --port 3190 [--sse]
    GET /__calls   requests and calls per tool (test only)
*/

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress, isAddressEqual, recoverTypedDataAddress, type Address, type Hex } from "viem";

export const FAKE_SEPOLIA_USDC: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

const DEFAULT_STATUS_PLAN = ["payment-submitted", "payment-verified", "payment-processing", "payment-included", "payment-safe", "payment-finalized"];

type JsonSchema = { type: "object"; properties?: Record<string, { type?: string }>; required?: string[]; additionalProperties?: boolean };
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export type ChainConfigAnswer = {
  networks: { chain_id: number; display_name: string; is_testnet: boolean; name: string }[];
  tokens: {
    address: string;
    chain_id: number;
    decimals: number;
    is_stablecoin: boolean;
    name: string;
    payment_protocol: string;
    permit2_spender: string;
    symbol: string;
    version: string;
  }[];
};

/** What HSP QA answered on 2026-12-01: the eight tools' input schemas (no description texts) and get_chain_config. */
export const HSP_QA = JSON.parse(readFileSync(new URL("../test/fixtures/hsp-qa-2026-12-01.json", import.meta.url), "utf8")) as {
  tools: Record<string, JsonSchema>;
  chain_config: ChainConfigAnswer;
};

/** A fault for the next call of one tool. */
export type FakeFault =
  | { kind: "http-before"; status: number } // answers HTTP `status`; the tool never runs
  | { kind: "http-after"; status: number } // the tool runs, then HTTP `status` is answered (HSP got it)
  | { kind: "rpc"; code: number; message: string } // a JSON-RPC error; the tool never runs
  | { kind: "gateway"; code: number; message: string } // the tool answers isError with this HSP code; it never runs
  | { kind: "tool-text"; text: string }; // the tool answers isError with plain text (no code field); it never runs

export type FakeOrder = {
  flowId: string;
  paymentRequestId: string;
  merchantName: string;
  payTo: Address;
  totalUsd: string;
  contents: Record<string, unknown>;
  quote: { eip712: Record<string, unknown> & { message: Record<string, string> }; totalRaw: string; expiresAt: number; payer: Address } | null;
  mandate: { flow_id: string; signature: string; payment_hash: string } | null;
  submitted: boolean;
  statusIndex: number;
  txHash: Hex | null;
  payer: Address | null;
};

export type FakeHspOptions = {
  port?: number;
  host?: string;
  chainId?: number;
  network?: string;
  token?: Address;
  decimals?: number;
  protocol?: "eip3009" | "permit2";
  coin?: string;
  /** Answer as text/event-stream instead of JSON. */
  sse?: boolean;
  quoteTtlMs?: number;
  /** What `prepare_payment` asks for in the token's units (default: the order's USD price, one to one). */
  tokenTotalRaw?: string;
  /** How long the payment authorization lasts, when not as long as the quote. */
  authorizationTtlMs?: number;
  /** Write the signing data's chain id as 0x text, as HSP QA does. */
  chainIdAsText?: boolean;
  statusPlan?: string[];
  /** Fixes `attribution_verified` to this value (otherwise: the expected merchant name matches the order's). */
  attribution?: boolean;
  /** Called on submit; the hash it returns becomes `tx_signature`. */
  onSubmit?: (order: { flowId: string; payer: Address; payTo: Address; token: Address; valueRaw: string; nonce: Hex }) => Promise<Hex>;
  /** Milliseconds; HSP's own clock (default: the real one). */
  clock?: () => number;
};

/**
  What differed in HSP QA's first real `prepare_payment` (2026-12-01): an order of 0.10 USD asked for 100021 units of a
  6-decimal USDC, the authorization lasted 3599 seconds, and the domain's chain id came as 0x text.
*/
export const HSP_QA_PREPARE: Pick<FakeHspOptions, "tokenTotalRaw" | "authorizationTtlMs" | "chainIdAsText"> = { tokenTotalRaw: "100021", authorizationTtlMs: 3_599_000, chainIdAsText: true };

function canonical(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonical);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
  return out;
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function text(result: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

function gatewayError(code: number, msg: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ code, msg }) }], isError: true };
}

function decimalToRaw(value: string, decimals: number): string {
  const [whole = "0", frac = ""] = value.split(".");
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

function rec(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

/** Checks arguments the way an MCP server checks its tool schema: missing, unknown or mistyped fields are refused. */
export function schemaProblem(schema: JsonSchema, args: Record<string, unknown>): string | null {
  for (const name of schema.required ?? []) if (!(name in args)) return `missing required argument ${name}`;
  for (const [name, value] of Object.entries(args)) {
    const property = schema.properties?.[name];
    if (!property) {
      if (schema.additionalProperties === false) return `unknown argument ${name}`;
      continue;
    }
    if (property.type === "string" && typeof value !== "string") return `${name} must be a string`;
    if (property.type === "object" && !rec(value)) return `${name} must be an object`;
  }
  return null;
}

/** HSP QA's get_chain_config answer, with the fake's own network and token in it (added, or in place of the same one). */
function chainConfigAnswer(own: { chainId: number; network: string; token: Address; decimals: number; protocol: string; coin: string; tokenName: string }): ChainConfigAnswer {
  const { networks, tokens } = HSP_QA.chain_config;
  return {
    networks: [
      ...networks.filter((n) => n.chain_id !== own.chainId),
      { chain_id: own.chainId, display_name: own.network, is_testnet: true, name: own.network },
    ],
    tokens: [
      ...tokens.filter((t) => t.chain_id !== own.chainId || !isAddressEqual(t.address as Address, own.token)),
      {
        address: own.token,
        chain_id: own.chainId,
        decimals: own.decimals,
        is_stablecoin: true,
        name: own.tokenName,
        payment_protocol: own.protocol,
        permit2_spender: tokens[0]!.permit2_spender,
        symbol: own.coin,
        version: "2",
      },
    ],
  };
}

export async function startFakeHsp(options: FakeHspOptions = {}) {
  const chainId = options.chainId ?? 11155111;
  const token = getAddress(options.token ?? FAKE_SEPOLIA_USDC);
  const known = HSP_QA.chain_config.tokens.find((t) => t.chain_id === chainId && isAddressEqual(t.address as Address, token));
  const network = options.network ?? HSP_QA.chain_config.networks.find((n) => n.chain_id === chainId)?.name ?? "sepolia";
  const decimals = options.decimals ?? 6;
  const protocol = options.protocol ?? "eip3009";
  const coin = options.coin ?? "USDC";
  const tokenName = known?.name ?? coin;
  const quoteTtlMs = options.quoteTtlMs ?? 5 * 60_000;
  const statusPlan = options.statusPlan ?? DEFAULT_STATUS_PLAN;
  const clock = options.clock ?? Date.now;
  const orders = new Map<string, FakeOrder>();
  const cartIds = new Set<string>();
  const sessions = new Set<string>();
  const faults = new Map<string, FakeFault>();
  const stats = { httpRequests: 0, toolCalls: {} as Record<string, number> };
  let attribution = options.attribution;
  /** While true, query_payment leaves tx_signature and to_pay_address empty (HSP has not filled them yet). */
  let hidePaymentFields = false;

  async function runTool(name: string, args: Record<string, any>): Promise<ToolResult> {
    switch (name) {
      case "get_chain_config":
        return text(chainConfigAnswer({ chainId, network, token, decimals, protocol, coin, tokenName }));
      case "create_order": {
        const cart = args.cart_mandate as Record<string, any>;
        if (!isAddress(args.pay_to)) return gatewayError(10001, "pay_to must be an EVM address");
        if ("merchant_authorization" in cart) return gatewayError(10001, "merchant_authorization is managed by HSP");
        const contents = rec(cart.contents);
        const method = rec(contents?.payment_request?.method_data?.[0]);
        const details = rec(contents?.payment_request?.details);
        if (!contents?.id || !contents.cart_expiry || !method || !details) return gatewayError(10001, "cart mandate is missing required fields");
        if (cartIds.has(contents.id)) return gatewayError(40001, "cart_mandate_id already used");
        if (method.supported_methods !== "https://www.x402.org/" || method.data?.x402Version !== 2) return gatewayError(10001, "x402 v2 only");
        // create_order's own description: network, chain_id, contract_address and coin come from get_chain_config.
        const d = method.data;
        if (d.network !== network || d.chain_id !== chainId || d.contract_address !== token || d.coin !== coin) return gatewayError(10001, "unsupported network or token");
        if (details.total?.amount?.currency !== "USD") return gatewayError(10001, "currency must be USD");
        if (Date.parse(contents.cart_expiry) <= clock()) return gatewayError(10001, "cart already expired");
        cartIds.add(contents.id);
        const flowId = randomUUID();
        const order: FakeOrder = {
          flowId,
          paymentRequestId: details.id ?? `pr-${flowId}`,
          merchantName: args.merchant_name,
          payTo: getAddress(args.pay_to),
          totalUsd: details.total.amount.value,
          contents,
          quote: null,
          mandate: null,
          submitted: false,
          statusIndex: -1,
          txHash: null,
          payer: null,
        };
        orders.set(flowId, order);
        return text({ flow_id: flowId, payment_request_id: order.paymentRequestId, payment_url: `https://fake-hsp.invalid/flow/${flowId}` });
      }
      case "get_order": {
        const order = orders.get(args.flow_id);
        if (!order) return gatewayError(10003, "order not found");
        return text({ flow_id: order.flowId, payment_request_id: order.paymentRequestId, merchant_name: order.merchantName, pay_to: order.payTo, gas_fee_advanced: true });
      }
      case "prepare_payment": {
        const order = orders.get(args.flow_id);
        if (!order) return gatewayError(10003, "order not found");
        if (order.submitted) return gatewayError(40001, "order already paid");
        if (args.protocol !== protocol) return gatewayError(10001, "protocol does not match the token");
        const payerText = args.payer;
        if (!isAddress(payerText)) return gatewayError(10001, "payer must be an EVM address");
        const totalRaw = options.tokenTotalRaw ?? decimalToRaw(order.totalUsd, decimals);
        const expiresAt = clock() + quoteTtlMs;
        const validBeforeMs = clock() + (options.authorizationTtlMs ?? quoteTtlMs);
        const message = {
          from: getAddress(payerText),
          to: order.payTo,
          value: totalRaw,
          validAfter: "0",
          validBefore: String(Math.floor(validBeforeMs / 1000)),
          nonce: `0x${randomBytes(32).toString("hex")}`,
        };
        const eip712 = {
          domain: { name: tokenName, version: "2", chainId: options.chainIdAsText ? `0x${chainId.toString(16)}` : chainId, verifyingContract: token },
          types: {
            EIP712Domain: [
              { name: "name", type: "string" },
              { name: "version", type: "string" },
              { name: "chainId", type: "uint256" },
              { name: "verifyingContract", type: "address" },
            ],
            TransferWithAuthorization: [
              { name: "from", type: "address" },
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
              { name: "validAfter", type: "uint256" },
              { name: "validBefore", type: "uint256" },
              { name: "nonce", type: "bytes32" },
            ],
          },
          primaryType: "TransferWithAuthorization",
          message,
        };
        order.quote = { eip712, totalRaw, expiresAt, payer: message.from };
        return text({
          eip712,
          cart_hash: sha256Hex(order.contents),
          token_total_raw: totalRaw,
          quote_expires_at: new Date(expiresAt).toISOString(),
          pay_to: order.payTo,
          payer: message.from,
          payment_request_id: order.paymentRequestId,
          payment_payload: { x402Version: 2, scheme: "exact", payload: { signature: "", authorization: message } },
          payment_mandate_contents: { payment_mandate_id: `pm-${order.flowId}`, payment_details_id: order.paymentRequestId, flow_id: order.flowId },
        });
      }
      case "finalize_payment": {
        const order = orders.get(rec(args.payment_mandate_contents)?.flow_id);
        if (!order || !order.quote) return gatewayError(10003, "no prepared payment");
        if (clock() >= order.quote.expiresAt) return gatewayError(30043, "quote expired, prepare the payment again");
        if (args.cart_hash !== sha256Hex(order.contents)) return gatewayError(10001, "cart_hash mismatch");
        const { EIP712Domain: _domain, ...types } = order.quote.eip712.types as Record<string, unknown>;
        const m = order.quote.eip712.message;
        let signer: Address;
        try {
          signer = await recoverTypedDataAddress({
            domain: { ...rec(order.quote.eip712.domain), chainId: BigInt(chainId) },
            types,
            primaryType: "TransferWithAuthorization",
            message: { ...m, value: BigInt(m.value!), validAfter: BigInt(m.validAfter!), validBefore: BigInt(m.validBefore!) },
            signature: args.signature as Hex,
          } as unknown as Parameters<typeof recoverTypedDataAddress>[0]);
        } catch {
          return gatewayError(10001, "signature cannot be recovered");
        }
        if (!isAddressEqual(signer, order.quote.payer)) return gatewayError(10002, "signature is not from the payer");
        order.mandate = { flow_id: order.flowId, signature: args.signature, payment_hash: sha256Hex({ signature: args.signature, cart_hash: args.cart_hash }) };
        return text({ payment_mandate_json: JSON.stringify(order.mandate) });
      }
      case "estimate_fee":
        return [...orders.values()].some((o) => o.paymentRequestId === args.payment_request_id) ? text({ gas_fee: "0.05", gas_fee_advanced: true }) : gatewayError(10003, "order not found");
      case "submit_payment": {
        let mandate: Record<string, unknown>;
        try {
          mandate = JSON.parse(args.payment_mandate_json);
        } catch {
          return gatewayError(10001, "payment_mandate_json is not JSON");
        }
        const order = orders.get(String(mandate.flow_id));
        if (!order || !order.mandate || !order.quote || order.mandate.signature !== mandate.signature) return gatewayError(10003, "unknown payment mandate");
        if (order.submitted) return gatewayError(40001, "payment already submitted");
        if (clock() >= order.quote.expiresAt) return gatewayError(30043, "quote expired, prepare the payment again");
        order.submitted = true;
        order.statusIndex = 0;
        order.payer = order.quote.payer;
        order.txHash = options.onSubmit
          ? await options.onSubmit({ flowId: order.flowId, payer: order.payer, payTo: order.payTo, token, valueRaw: order.quote.totalRaw, nonce: order.quote.eip712.message.nonce as Hex })
          : `0x${randomBytes(32).toString("hex")}`;
        return text({ status: statusPlan[0], flow_id: order.flowId, payment_request_id: order.paymentRequestId });
      }
      case "query_payment": {
        const order = args.flow_id ? orders.get(args.flow_id) : [...orders.values()].find((o) => o.paymentRequestId === args.payment_request_id);
        if (!order) return gatewayError(10003, "payment not found");
        let status = "payment-required";
        if (order.submitted) {
          status = statusPlan[Math.min(order.statusIndex, statusPlan.length - 1)]!;
          order.statusIndex += 1;
        }
        const broadcast = order.submitted && !["payment-submitted", "payment-verified"].includes(status);
        return text({
          attribution_verified: attribution ?? args.expected_merchant_name === order.merchantName,
          payment: {
            status,
            status_reason: status === "payment-failed" ? "fake failure" : "",
            flow_id: order.flowId,
            payment_request_id: order.paymentRequestId,
            network,
            chain: `eip155:${chainId}`,
            token: coin,
            token_address: token,
            payer_address: order.payer ?? "",
            to_pay_address: hidePaymentFields ? "" : order.payTo,
            tx_signature: broadcast && !hidePaymentFields ? order.txHash : "",
            gas_fee_advanced: true,
          },
        });
      }
      default:
        return gatewayError(10001, "unknown tool");
    }
  }

  function reply(res: ServerResponse, status: number, message: unknown, headers: Record<string, string> = {}): void {
    if (options.sse && status === 200 && message !== undefined) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
      res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      return;
    }
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(message === undefined ? "" : JSON.stringify(message));
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake.local");
    if (url.pathname === "/__calls") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(stats));
      return;
    }
    stats.httpRequests += 1;
    const session = req.headers["mcp-session-id"];
    if (req.method === "DELETE") {
      if (typeof session === "string") sessions.delete(session);
      res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let message: Record<string, any>;
    try {
      message = JSON.parse(await readBody(req));
    } catch {
      reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const id = message.id;
    if (message.method === "initialize") {
      // "initialize" can carry an http-before fault too (joining fails).
      const joinFault = faults.get("initialize");
      faults.delete("initialize");
      if (joinFault?.kind === "http-before") {
        reply(res, joinFault.status, { error: "fault" });
        return;
      }
      const sessionId = randomUUID();
      sessions.add(sessionId);
      const result = { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-hsp", version: "0.0.0" } };
      reply(res, 200, { jsonrpc: "2.0", id, result }, { "mcp-session-id": sessionId });
      return;
    }
    if (typeof session !== "string" || !sessions.has(session)) {
      reply(res, typeof session === "string" ? 404 : 400, { jsonrpc: "2.0", id: id ?? null, error: { code: -32001, message: "Session not found" } });
      return;
    }
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (message.method === "tools/list") {
      reply(res, 200, { jsonrpc: "2.0", id, result: { tools: Object.entries(HSP_QA.tools).map(([name, inputSchema]) => ({ name, inputSchema })) } });
      return;
    }
    if (message.method !== "tools/call") {
      reply(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const name = String(message.params?.name ?? "");
    const args = rec(message.params?.arguments) ?? {};
    const schema = HSP_QA.tools[name];
    if (!schema) {
      reply(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: `Tool ${name} not found` } });
      return;
    }
    const problem = schemaProblem(schema, args);
    if (problem) {
      reply(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: `Invalid arguments for tool ${name}: ${problem}` } });
      return;
    }
    stats.toolCalls[name] = (stats.toolCalls[name] ?? 0) + 1;
    const fault = faults.get(name);
    faults.delete(name);
    if (fault?.kind === "http-before") {
      reply(res, fault.status, { error: "fault" });
      return;
    }
    if (fault?.kind === "rpc") {
      reply(res, 200, { jsonrpc: "2.0", id, error: { code: fault.code, message: fault.message } });
      return;
    }
    if (fault?.kind === "gateway") {
      reply(res, 200, { jsonrpc: "2.0", id, result: gatewayError(fault.code, fault.message) });
      return;
    }
    if (fault?.kind === "tool-text") {
      reply(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: fault.text }], isError: true } });
      return;
    }
    const result = await runTool(name, args);
    if (fault?.kind === "http-after") {
      reply(res, fault.status, { error: "fault" });
      return;
    }
    reply(res, 200, { jsonrpc: "2.0", id, result });
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String((error as Error)?.message ?? error) }));
    });
  });
  await new Promise<void>((resolve) => http.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://${options.host ?? "127.0.0.1"}:${port}/`,
    port,
    orders,
    stats: () => structuredClone(stats),
    /** The next call of `tool` meets this fault. */
    fault(tool: string, fault: FakeFault) {
      faults.set(tool, fault);
    },
    setAttribution(value: boolean | undefined) {
      attribution = value;
    },
    setHidePaymentFields(value: boolean) {
      hidePaymentFields = value;
    },
    /** Forgets every session, as a restarted server would. */
    dropSessions() {
      sessions.clear();
    },
    async close() {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

export type FakeHsp = Awaited<ReturnType<typeof startFakeHsp>>;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const fake = await startFakeHsp({
    port: Number(flag("--port") ?? 3190),
    chainId: flag("--chain-id") ? Number(flag("--chain-id")) : undefined,
    token: flag("--token") as Address | undefined,
    sse: argv.includes("--sse"),
    ...(argv.includes("--qa-prepare") ? HSP_QA_PREPARE : {}),
  });
  console.log(JSON.stringify({ event: "fake_hsp_listening", url: fake.url }));
  const stop = async () => {
    await fake.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}
