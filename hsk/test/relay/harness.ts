/*
  Test harness: the relay's real HTTP handler and service, with a fake HSP MCP
  server (relay/fake-hsp.ts) and an in-memory settlement chain.
*/

import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createMinuteLimiter } from "../../relay/auth.ts";
import { READ_RATE_FACTOR } from "../../relay/config.ts";
import { startFakeHsp, FAKE_SEPOLIA_USDC, type FakeHsp, type FakeHspOptions } from "../../relay/fake-hsp.ts";
import { openFlowStore, type FlowStore } from "../../relay/flow-store.ts";
import { createRelayHandler } from "../../relay/http.ts";
import { createHspMcpClient, type HspMcp } from "../../relay/mcp-client.ts";
import type { EscrowChain, RegisterArgs } from "../../relay/registrar.ts";
import { createRelayService, type RelayService } from "../../relay/service.ts";
import { routeHash } from "../../src/tca.ts";
import type { RouterPromise } from "../../src/promise.ts";

/** Test-only shared secret: repeated letters, nothing random. */
export const SECRET = "r".repeat(40);
export const CHAIN_ID = 11155111;
export const ESCROW = getAddress("0x00000000000000000000000000000000000000e5");
export const TOKEN = getAddress(FAKE_SEPOLIA_USDC);

export type FakeChain = EscrowChain & {
  balances: Map<string, bigint>;
  payments: Map<string, { status: "success" | "reverted"; transfers: { from: Address; value: bigint }[] }>;
  onChainOrders: Map<string, { status: number; seller: Address; amount: bigint; promiseHash: Hex }>;
  sent: RegisterArgs[];
  /** EIP-3009 authorizations used on chain, as "payer:nonce" (lower case). */
  usedAuthorizations: Set<string>;
  /** How far the chain's latest block lags behind the relay's clock (ms). */
  lagMs: number;
  /** Pays as HSP's gateway would: moves `value` from the payer to the escrow in one transaction. */
  pay(payer: Address, value: bigint, nonce?: Hex): Hex;
};

export function fakeChain(input: { registrar: Address; decimals?: number; chainId?: number; token?: Address; clock?: () => number }): FakeChain {
  const clock = input.clock ?? Date.now;
  const usedAuthorizations = new Set<string>();
  const balances = new Map<string, bigint>();
  const payments: FakeChain["payments"] = new Map();
  const onChainOrders: FakeChain["onChainOrders"] = new Map();
  const sent: RegisterArgs[] = [];
  const pendingTx = new Map<string, RegisterArgs>();
  let nonce = 0;
  const key = (orderId: string, buyer: string) => `${orderId.toLowerCase()}:${buyer.toLowerCase()}`;
  const nextHash = (label: string) => keccak256(toHex(`${label}:${nonce++}`));
  const chain: FakeChain = {
    balances,
    payments,
    onChainOrders,
    sent,
    usedAuthorizations,
    lagMs: 0,
    pay(payer, value, nonce) {
      const hash = nextHash("payment");
      if (nonce) usedAuthorizations.add(`${payer}:${nonce}`.toLowerCase());
      balances.set(payer.toLowerCase(), (balances.get(payer.toLowerCase()) ?? 0n) - value);
      payments.set(hash, { status: "success", transfers: [{ from: payer, value }] });
      return hash;
    },
    chainId: async () => input.chainId ?? CHAIN_ID,
    escrowToken: async () => input.token ?? TOKEN,
    escrowRegistrar: async () => input.registrar,
    tokenBalance: async (_token, owner) => balances.get(owner.toLowerCase()) ?? 0n,
    tokenDecimals: async () => input.decimals ?? 6,
    paymentTransfers: async (txHash) => payments.get(txHash) ?? { status: "missing", transfers: [] },
    order: async (orderId, buyer) => onChainOrders.get(key(orderId, buyer)) ?? { status: 0, seller: ESCROW, amount: 0n, promiseHash: "0x" },
    async sendRegister(args) {
      if (onChainOrders.has(key(args.orderId, args.buyer))) throw new Error("OrderExists");
      sent.push(args);
      const hash = nextHash("register");
      pendingTx.set(hash, args);
      return hash;
    },
    async waitRegister(txHash) {
      const args = pendingTx.get(txHash);
      if (!args || onChainOrders.has(key(args.orderId, args.buyer))) return { status: "reverted", blockNumber: 2n, registered: false };
      onChainOrders.set(key(args.orderId, args.buyer), { status: 1, seller: args.seller, amount: args.amount, promiseHash: args.promiseHash });
      return { status: "success", blockNumber: 1n, registered: true };
    },
    authorization: async (_token, authorizer, nonce) => ({
      used: usedAuthorizations.has(`${authorizer}:${nonce}`.toLowerCase()),
      blockTimestamp: BigInt(Math.floor((clock() - chain.lagMs) / 1000)),
    }),
  };
  return chain;
}

export type Harness = {
  url: string;
  fake: FakeHsp;
  chain: FakeChain;
  router: PrivateKeyAccount;
  registrar: PrivateKeyAccount;
  service: RelayService;
  store: FlowStore;
  dataDir: string;
  logs: Record<string, unknown>[];
  /** Moves the relay's clock forward (ms). */
  advance(ms: number): void;
  /** A second service on the same ledger folder, as after a restart. */
  restart(): RelayService;
  close(): Promise<void>;
};

export async function startHarness(
  options: { fake?: FakeHspOptions; ratePerMinute?: number; chain?: Partial<Parameters<typeof fakeChain>[0]>; wrapHsp?: (hsp: HspMcp) => HspMcp; noEscrow?: boolean } = {},
): Promise<Harness> {
  const router = privateKeyToAccount(generatePrivateKey());
  const registrar = privateKeyToAccount(generatePrivateKey());
  let offset = 0;
  const clock = () => Date.now() + offset;
  const chain = fakeChain({ registrar: registrar.address, clock, ...options.chain });
  const fake = await startFakeHsp({ chainId: CHAIN_ID, clock, onSubmit: async (o) => chain.pay(o.payer, BigInt(o.valueRaw), o.nonce), ...options.fake });
  const dataDir = mkdtempSync(join(tmpdir(), "hsk-relay-test-"));
  const logs: Record<string, unknown>[] = [];
  const log = (event: Record<string, unknown>) => void logs.push(event);
  const build = () => {
    const store = openFlowStore(dataDir);
    const client = createHspMcpClient({ url: fake.url, clock });
    const hsp = options.wrapHsp ? options.wrapHsp(client) : client;
    const settlement = options.noEscrow ? { chain: null, escrow: null } : { chain, escrow: ESCROW };
    return {
      store,
      service: createRelayService({ hsp, store, ...settlement, routerAccount: router, registrarAddress: registrar.address, merchantName: "Test Team", clock, log }),
    };
  };
  const { store, service } = build();
  const rate = options.ratePerMinute ?? 1000;
  const handler = createRelayHandler({
    service,
    secret: SECRET,
    limiter: createMinuteLimiter(rate, clock),
    readLimiter: createMinuteLimiter(rate * READ_RATE_FACTOR, clock),
    health: () => ({ escrow: ESCROW }),
    log,
  });
  const server: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    fake,
    chain,
    router,
    registrar,
    service,
    store,
    dataDir,
    logs,
    advance(ms) {
      offset += ms;
    },
    restart: () => build().service,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fake.close();
    },
  };
}

/** A promise as the app's seller_commitment builds it (the relay sets the seller). */
export function promiseFor(seller: Address, nowSec = Math.floor(Date.now() / 1000)): RouterPromise {
  return {
    chainId: 8453n,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    blockNumber: 64_143_677n,
    promisedOut: 2_988_771_109_861_173n,
    toleranceBps: 10,
    expiresAt: BigInt(nowSec + 600),
    seller,
    routeHash: routeHash({ to: ESCROW, data: "0x12", value: 0n }),
  };
}

/** Signs HSP's EIP-3009 data as a wallet's eth_signTypedData_v4 would. */
export async function signPayment(account: PrivateKeyAccount, typedData: Record<string, unknown>): Promise<Hex> {
  const t = typedData as { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
  const { EIP712Domain: _domain, ...types } = t.types;
  const m = t.message;
  return account.signTypedData({
    domain: { ...t.domain, chainId: BigInt(t.domain.chainId as number) },
    types,
    primaryType: t.primaryType,
    message: { ...m, value: BigInt(m.value as string), validAfter: BigInt(m.validAfter as string), validBefore: BigInt(m.validBefore as string) },
  } as unknown as Parameters<PrivateKeyAccount["signTypedData"]>[0]);
}

/** POSTs or GETs the relay with the shared secret (or another header). */
export async function call(url: string, method: "GET" | "POST", path: string, body?: unknown, auth: string | null = `Bearer ${SECRET}`): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (auth !== null) headers.authorization = auth;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${url}${path}`, { method, headers, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}
