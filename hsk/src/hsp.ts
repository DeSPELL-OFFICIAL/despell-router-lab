/*
  HSP (HashKey Merchant) payment of the route fee.

  HSP's QA server only answers allow-listed IPs, so the app never calls HSP
  directly. Live mode calls the seller's relay on a fixed-IP VM over HTTPS with a
  shared bearer secret. The relay holds the router key (it signs the promise when
  it opens the order) and the HSP credentials; this side only checks what comes
  back:

    order     the promise the relay signed is ours field for field, its digest
              is ours, the signature recovers to the relay's router address,
              pay_to is our settlement escrow on our settlement chain, and the
              order id follows the relay's rule.
    prepare   the EIP-3009 authorization the wallet will sign is exactly: this
              chain, the escrow's token, from the payer, to the escrow, this
              amount (HSP's own, within 1% of the fee), a window of at most an
              hour. That amount is then the only one that is confirmed, counted
              as registered and split by the verdict.

  Simulated mode, used in a deployment whose relay is not set, runs the same steps
  with no outside calls. Its signature request is a `SimulatedHspPayment`
  message under a domain with no chain and no contract, so it authorizes
  nothing anywhere.

  Neither client keeps anything between calls. What the server checked when it
  opened and prepared a payment (`FlowKnown`) goes back to the caller inside
  the signed payment state (state.ts, slot p) and comes back with the next
  call; live payments are then asked about on the relay, whose ledger is the
  source of truth.
*/

import { getAddress, isAddress, isAddressEqual, isHex, keccak256, recoverTypedDataAddress, size, stringToBytes, type Address, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import { promiseFromJson, promiseHash, verifyPromiseSignature, type RouterPromise } from "./promise.ts";
import type { Fetch } from "./rpc.ts";
import { untrusted, type Untrusted } from "./units.ts";
import { FEE_SLACK_BPS, ROUTE_FEE_USD } from "./constants.ts";

export type HspMode = "live" | "simulated";

export type HspPayment = {
  readonly status: string | null;
  readonly attributionVerified: boolean | null;
  readonly txHash: Hex | null;
  readonly statusReason: Untrusted | null;
};

export const REGISTER_STATES = ["pending", "sent", "confirmed", "failed", "refused"] as const;

/** The relay's register of the escrow order, as it reports it. Shown only: `registered` decides. */
export type HspRegister = {
  readonly state: (typeof REGISTER_STATES)[number];
  readonly txHash: Hex | null;
  readonly reason: Untrusted | null;
};

export type HspFlow = {
  readonly flowId: string;
  /** The escrow order id (bytes32). */
  readonly orderId: Hex;
  readonly stage: string;
  readonly payTo: Address;
  readonly chainId: number;
  readonly network: string;
  readonly token: Address;
  readonly decimals: number;
  readonly priceUsd: string;
  readonly promiseHash: Hex;
  readonly promiseSignature: Hex | null;
  readonly routerAddress: Address;
  readonly payer: Address | null;
  readonly amountRaw: string | null;
  readonly payment: HspPayment | null;
  /** The escrow order is registered for this payer and amount (live: the relay's register step confirmed). */
  readonly registered: boolean;
  /** Null before the relay has begun to register, in a state this server does not know, and in simulated mode. */
  readonly register: HspRegister | null;
  readonly pendingLabel: string | null;
  readonly pollingStopped: boolean;
};

export type HspConfirmed = { readonly payTo: Address; readonly payer: Address; readonly amountRaw: string };

export type HspPrepared = HspConfirmed & {
  readonly decimals: number;
  readonly quoteExpiresAt: string | null;
  readonly balanceSufficient: boolean | null;
  /** Hand to the wallet unchanged (eth_signTypedData_v4). */
  readonly typedData: Record<string, unknown>;
};

export type HspError = { readonly ok: false; readonly error: string; readonly message: string; readonly hspMessage?: Untrusted };
export type HspResult<T> = { readonly ok: true; readonly value: T } | HspError;

export const SIM_STAGES = ["created", "prepared", "finalized", "submitted"] as const;
export type SimStage = (typeof SIM_STAGES)[number];

/**
  What the server checked about one payment, carried in the signed payment state between calls: the order (flow
  id, escrow order id, promise, price cap in the token's decimals, where it pays), and once prepared the payer and
  amount. Simulated payments also carry the step they reached.
*/
export type FlowKnown = {
  readonly flowId: string;
  readonly orderId: Hex;
  readonly promiseHash: Hex;
  readonly priceUsd: string;
  /** The fee in the settlement token's base units (decimal string): the payment cap. */
  readonly priceRaw: string;
  readonly decimals: number;
  readonly payTo: Address;
  readonly chainId: number;
  readonly network: string;
  readonly token: Address;
  readonly routerAddress: Address;
  readonly promiseSignature: Hex | null;
  readonly payer: Address | null;
  readonly amountRaw: string | null;
  readonly simStage: SimStage | null;
};

/** Reads FlowKnown back from JSON (a payment state's payload), or null. Never throws. */
export function flowKnownFromJson(value: unknown): FlowKnown | null {
  const k = record(value);
  if (!k || !isFlowId(k.flowId)) return null;
  const orderId = hex32(k.orderId);
  const promise = hex32(k.promiseHash);
  const payTo = addr(k.payTo);
  const token = addr(k.token);
  const router = addr(k.routerAddress);
  if (!orderId || !promise || !payTo || !token || !router) return null;
  if (typeof k.priceUsd !== "string" || !/^\d{1,6}\.\d{2}$/u.test(k.priceUsd) || !digits(k.priceRaw)) return null;
  if (!Number.isInteger(k.decimals) || (k.decimals as number) < 2 || (k.decimals as number) > 36) return null;
  if (!Number.isSafeInteger(k.chainId) || typeof k.network !== "string" || k.network.length > 40) return null;
  const signature = k.promiseSignature === null ? null : typeof k.promiseSignature === "string" && isHex(k.promiseSignature) ? (k.promiseSignature as Hex) : undefined;
  if (signature === undefined) return null;
  const payer = k.payer === null ? null : addr(k.payer);
  if (payer === null && k.payer !== null) return null;
  const amountRaw = k.amountRaw === null ? null : digits(k.amountRaw);
  if (amountRaw === null && k.amountRaw !== null) return null;
  const simStage = k.simStage === null ? null : (SIM_STAGES as readonly unknown[]).includes(k.simStage) ? (k.simStage as SimStage) : undefined;
  if (simStage === undefined) return null;
  return {
    flowId: k.flowId,
    orderId,
    promiseHash: promise,
    priceUsd: k.priceUsd,
    priceRaw: k.priceRaw as string,
    decimals: k.decimals as number,
    payTo,
    chainId: k.chainId as number,
    network: k.network,
    token,
    routerAddress: router,
    promiseSignature: signature,
    payer,
    amountRaw,
    simStage,
  };
}

export type HspOpened = { readonly flow: HspFlow; readonly known: FlowKnown };

export interface HspClient {
  readonly mode: HspMode;
  routerAddress(): Promise<HspResult<Address>>;
  /** `flowSeed`: simulated payments only, a server-derived value that makes the simulated flow id deterministic. */
  createOrder(input: { readonly promise: RouterPromise; readonly priceUsd: string; readonly flowSeed?: string }): Promise<HspResult<HspOpened>>;
  prepare(known: FlowKnown, payer: Address): Promise<HspResult<{ readonly prepared: HspPrepared; readonly known: FlowKnown }>>;
  finalize(known: FlowKnown, signature: Hex, confirmed: HspConfirmed): Promise<HspResult<{ readonly confirm: HspConfirmed; readonly known: FlowKnown }>>;
  submit(known: FlowKnown, confirmed: HspConfirmed): Promise<HspResult<HspOpened>>;
  status(known: FlowKnown, refresh: boolean): Promise<HspResult<HspOpened>>;
}

/** The escrow order id for a relay flow: keccak256("despell-hsp-flow:" + flowId), the relay's rule. */
export function orderIdForFlow(flowId: string): Hex {
  return keccak256(stringToBytes(`despell-hsp-flow:${flowId}`));
}

export function isFlowId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(value) && !/^\.+$/u.test(value);
}

function fail(error: string, message: string, hspMessage?: Untrusted): HspError {
  return { ok: false, error, message, ...(hspMessage ? { hspMessage } : {}) };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function addr(value: unknown): Address | null {
  return typeof value === "string" && isAddress(value, { strict: false }) ? getAddress(value) : null;
}

function hex32(value: unknown): Hex | null {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/u.test(value) ? (value.toLowerCase() as Hex) : null;
}

function digits(value: unknown): string | null {
  return typeof value === "string" && /^\d{1,78}$/u.test(value) ? value : null;
}

function short(value: unknown, limit: number): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, limit) : null;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The longest payment authorization window accepted. HSP QA's lasts 3599 seconds (read 2026-12-01). */
export const PAYMENT_WINDOW_MAX_SEC = 60 * 60;
/** Clock difference tolerated between HSP and this server when checking the authorization window. */
export const CLOCK_SKEW_SEC = 60;

/** USD price text ("0.10") to settlement-token base units, or null. */
export function priceToRaw(priceUsd: string, decimals: number): bigint | null {
  const match = /^(\d{1,6})\.(\d{2})$/u.exec(priceUsd);
  if (!match || decimals < 2) return null;
  return (BigInt(match[1]!) * 100n + BigInt(match[2]!)) * 10n ** BigInt(decimals - 2);
}

/** Is `totalRaw` within FEE_SLACK_BPS of the order price (USD, two decimals) in the token's units? The relay and the app ask this one. */
export function totalMatchesPrice(totalRaw: string, priceUsd: string, decimals: number): boolean {
  const [whole = "0", fraction = ""] = priceUsd.split(".");
  const cents = BigInt(whole) * 100n + BigInt((fraction + "00").slice(0, 2));
  const expected = (cents * 10n ** BigInt(decimals)) / 100n;
  if (expected <= 0n) return false;
  const total = BigInt(totalRaw);
  const diff = total > expected ? total - expected : expected - total;
  return diff * 10_000n <= expected * BigInt(FEE_SLACK_BPS);
}

/** May HSP ask the payer for `amountRaw` as the route fee, in a token of `decimals`? */
export function feeInRange(amountRaw: bigint, decimals: number): boolean {
  return totalMatchesPrice(amountRaw.toString(), ROUTE_FEE_USD, decimals);
}

// ---------------------------------------------------------------- live (relay)

export type RelayConfig = {
  /** https://…, or http on 127.0.0.1/localhost for a local relay. */
  readonly url: string;
  /** At least 32 characters. Sent only as the Authorization header. */
  readonly secret: string;
  /** The settlement escrow HSP pays into, its chain, and its token and decimals (read from the chain, never from the relay). */
  readonly escrow: Address;
  readonly chainId: number;
  readonly token: Address;
  readonly decimals: number;
  readonly fetch?: Fetch;
  readonly timeoutMs?: number;
  /** Unix seconds. */
  readonly nowSec?: () => number;
};

export function relayUrlAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.username || u.password || u.search || u.hash) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

const EIP3009_FIELDS = [
  ["from", "address"],
  ["to", "address"],
  ["value", "uint256"],
  ["validAfter", "uint256"],
  ["validBefore", "uint256"],
  ["nonce", "bytes32"],
] as const;
const DOMAIN_FIELDS = [
  ["name", "string"],
  ["version", "string"],
  ["chainId", "uint256"],
  ["verifyingContract", "address"],
] as const;

function fieldsAre(fields: unknown, expected: readonly (readonly [string, string])[]): boolean {
  return (
    Array.isArray(fields) &&
    fields.length === expected.length &&
    expected.every(([name, type], i) => {
      const f = record(fields[i]);
      return f !== null && f.name === name && f.type === type;
    })
  );
}

function uintOf(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return typeof value === "string" && /^\d{1,78}$/u.test(value) ? BigInt(value) : null;
}

function chainIdOf(value: unknown): number | null {
  if (typeof value === "string" && /^(\d{1,15}|0x[0-9a-fA-F]{1,12})$/u.test(value)) return Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
  HSP's signing data in the one form that the wallet, this app and the relay all hash alike. Signing libraries derive
  the domain's types from its values: a chain id sent as text, or a domain field beside the four, would change the
  digest without a word, and the relay would then see another signer. So the domain is its four EIP-3009 fields with
  the chain id as a number. Where the types leave `EIP712Domain` out and the domain is exactly those four fields, their
  standard types are put in (`eth_signTypedData_v4` needs them). Anything else comes back as it is, for
  `checkPaymentTypedData` to refuse.
*/
export function walletTypedData(raw: unknown): unknown {
  const data = record(raw);
  const domain = record(data?.domain);
  const types = record(data?.types);
  const chainId = chainIdOf(domain?.chainId);
  if (!data || !domain || !types || chainId === null) return raw;
  if (!DOMAIN_FIELDS.every(([name]) => name in domain)) return raw;
  const named = "EIP712Domain" in types;
  if (!named && Object.keys(domain).length !== DOMAIN_FIELDS.length) return raw;
  return {
    domain: { name: domain.name, version: domain.version, chainId, verifyingContract: domain.verifyingContract },
    types: named ? types : { EIP712Domain: DOMAIN_FIELDS.map(([name, type]) => ({ name, type })), ...types },
    primaryType: data.primaryType,
    message: data.message,
  };
}

/**
  Checks the payment authorization (in `walletTypedData`'s form) before it reaches the wallet. Returns an error
  code, or null when it is exactly the expected EIP-3009 transfer.
*/
export function checkPaymentTypedData(
  raw: unknown,
  expect: { chainId: number; token: Address; payer: Address; escrow: Address; value: string; nowSec: number },
): string | null {
  const data = record(raw);
  const domain = record(data?.domain);
  const types = record(data?.types);
  const message = record(data?.message);
  if (!data || !domain || !types || !message) return "payment_typed_data_invalid";
  if (data.primaryType !== "TransferWithAuthorization") return "payment_not_eip3009";
  const shape =
    fieldsAre(types.TransferWithAuthorization, EIP3009_FIELDS) &&
    fieldsAre(types.EIP712Domain, DOMAIN_FIELDS) &&
    Object.keys(types).every((key) => key === "EIP712Domain" || key === "TransferWithAuthorization");
  if (!shape) return "payment_typed_data_shape";
  // Anything but these types in the domain would be left out of the digest by the wallet's library.
  if (Object.keys(domain).length !== DOMAIN_FIELDS.length || typeof domain.name !== "string" || typeof domain.version !== "string" || domain.version === "") return "payment_typed_data_shape";
  if (domain.chainId !== expect.chainId) return "payment_wrong_chain";
  const verifying = addr(domain.verifyingContract);
  if (!verifying || !isAddressEqual(verifying, expect.token)) return "payment_wrong_token";
  const from = addr(message.from);
  if (!from || !isAddressEqual(from, expect.payer)) return "payment_wrong_payer";
  const to = addr(message.to);
  if (!to || !isAddressEqual(to, expect.escrow)) return "payment_wrong_recipient";
  if (uintOf(message.value) !== BigInt(expect.value)) return "payment_wrong_amount";
  const after = uintOf(message.validAfter);
  const before = uintOf(message.validBefore);
  const now = BigInt(expect.nowSec);
  // HSP builds the window on its own clock; allow a minute of skew either way.
  const skew = BigInt(CLOCK_SKEW_SEC);
  if (after === null || before === null || after > now + skew || before <= now || before > now + BigInt(PAYMENT_WINDOW_MAX_SEC) + skew) return "payment_wrong_window";
  if (!hex32(message.nonce)) return "payment_typed_data_invalid";
  return null;
}

type RelayReply = { status: number; body: Record<string, unknown> };

/** The promise fields the relay takes (it sets the seller itself). */
export function relayPromiseInput(promise: RouterPromise): Record<string, string | number> {
  return {
    chainId: promise.chainId.toString(),
    sellToken: promise.sellToken,
    buyToken: promise.buyToken,
    sellAmount: promise.sellAmount.toString(),
    blockNumber: promise.blockNumber.toString(),
    promisedOut: promise.promisedOut.toString(),
    toleranceBps: promise.toleranceBps,
    expiresAt: promise.expiresAt.toString(),
    routeHash: promise.routeHash,
  };
}

export function createRelayHspClient(config: RelayConfig): HspClient {
  if (!relayUrlAllowed(config.url)) throw new Error("HSK_RELAY_URL must be https (or http on localhost)");
  if (config.secret.length < 32) throw new Error("HSK_RELAY_SHARED_SECRET must be at least 32 characters");
  if (!Number.isInteger(config.decimals) || config.decimals < 2 || config.decimals > 36) throw new Error("token decimals must be read from the chain");
  const base = config.url.replace(/\/+$/u, "");
  const nowSec = config.nowSec ?? (() => Math.floor(Date.now() / 1000));
  let router: Address | null = null;

  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<RelayReply | HspError> {
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${config.secret}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await (config.fetch ?? fetch)(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(config.timeoutMs ?? 25_000),
      });
    } catch {
      return fail("hsp_unavailable", "The HSP relay did not answer.");
    }
    if (response.status === 401) return fail("relay_unauthorized", "The HSP relay refused this server's secret.");
    const text = await response.text().catch(() => "");
    if (text.length > 256 * 1024) return fail("relay_bad_response", "The HSP relay answered with too much data.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail("relay_bad_response", "The HSP relay answered with something that is not JSON.");
    }
    const json = record(parsed);
    if (!json) return fail("relay_bad_response", "The HSP relay answered with something that is not an object.");
    return { status: response.status, body: json };
  }

  function relayError(reply: RelayReply): HspError {
    const code = typeof reply.body.error === "string" && /^[a-z0-9_]{1,60}$/u.test(reply.body.error) ? reply.body.error : `relay_http_${reply.status}`;
    const hsp = record(reply.body.hsp_message);
    const text = hsp && typeof hsp.untrusted_text === "string" ? untrusted(hsp.untrusted_text) : undefined;
    const known: Record<string, string> = {
      quote_expired: "The HSP quote expired. Prepare the payment again and sign the new request.",
      hsp_unavailable: "HSP is not reachable from the relay right now.",
      already_submitted: "This payment was already submitted.",
      wrong_stage: "This payment is not at that step.",
      insufficient_balance: "The paying wallet does not hold enough of the settlement token.",
      flow_not_found: "The relay does not know this payment.",
    };
    return fail(code, known[code] ?? "The HSP relay refused the request.", text);
  }

  /** The carried payment must be one of this relay's, paying our escrow on our chain in our token. */
  function knownIsOurs(known: FlowKnown): boolean {
    return (
      known.simStage === null &&
      isAddressEqual(known.payTo, config.escrow) &&
      known.chainId === config.chainId &&
      isAddressEqual(known.token, config.token) &&
      known.decimals === config.decimals &&
      known.orderId === orderIdForFlow(known.flowId)
    );
  }

  /** Reads the relay's flow, checked against what was carried. Returns the view and what is now known (payer, amount). */
  function readFlow(raw: unknown, known: FlowKnown): HspOpened | null {
    const f = record(raw);
    if (!f || !isFlowId(f.flow_id)) return null;
    const orderId = hex32(f.order_id);
    const promise = hex32(f.promise_hash);
    const payTo = addr(f.pay_to);
    const token = addr(f.token);
    const routerAddress = addr(f.router_address);
    if (!orderId || !promise || !payTo || !token || !routerAddress) return null;
    if (!same(orderId, known.orderId) || !same(promise, known.promiseHash)) return null;
    if (!isAddressEqual(payTo, config.escrow) || f.chain_id !== config.chainId || !isAddressEqual(token, config.token)) return null;
    const payment = record(f.payment);
    const reg = record(f.register);
    const prepared = record(f.prepared);
    const payer = addr(prepared?.payer) ?? known.payer;
    const amountRaw = digits(prepared?.token_total_raw) ?? known.amountRaw;
    if (amountRaw !== null && !feeInRange(BigInt(amountRaw), config.decimals)) return null;
    // Registered means: the relay confirmed register() for this order, this payer, this amount, this promise.
    const registered =
      !!reg &&
      reg.state === "confirmed" &&
      !!payer &&
      !!amountRaw &&
      same(String(reg.order_id ?? ""), orderId) &&
      same(String(reg.promise_hash ?? ""), promise) &&
      !!addr(reg.buyer) &&
      isAddressEqual(addr(reg.buyer)!, payer) &&
      reg.amount === amountRaw;
    const statusReason = record(payment?.status_reason);
    const registerState = REGISTER_STATES.find((state) => state === reg?.state);
    const registerReason = short(reg?.reason, 200);
    if (f.flow_id !== known.flowId) return null;
    const flow: HspFlow = {
      flowId: f.flow_id,
      orderId,
      stage: short(f.stage, 40) ?? "unknown",
      payTo,
      chainId: config.chainId,
      network: short(f.network, 40) ?? "",
      token,
      decimals: config.decimals,
      priceUsd: short(f.price_usd, 20) ?? "",
      promiseHash: promise,
      promiseSignature: typeof f.promise_signature === "string" && isHex(f.promise_signature) ? (f.promise_signature as Hex) : null,
      routerAddress,
      payer,
      amountRaw,
      payment: payment
        ? {
            status: short(payment.status, 40),
            attributionVerified: typeof payment.attribution_verified === "boolean" ? payment.attribution_verified : null,
            txHash: hex32(payment.tx_hash),
            statusReason: statusReason && typeof statusReason.untrusted_text === "string" ? untrusted(statusReason.untrusted_text) : null,
          }
        : null,
      registered,
      register: registerState ? { state: registerState, txHash: hex32(reg?.tx_hash), reason: registerReason ? untrusted(registerReason) : null } : null,
      pendingLabel: short(f.pending_label, 40),
      pollingStopped: f.polling_stopped === true,
    };
    return { flow, known: { ...known, payer, amountRaw } };
  }

  async function routerAddress(): Promise<HspResult<Address>> {
    if (router) return { ok: true, value: router };
    const reply = await call("GET", "/v1/router");
    if ("ok" in reply) return reply;
    if (reply.status !== 200) return relayError(reply);
    const found = addr(reply.body.router_address);
    const escrow = addr(reply.body.escrow);
    if (!found) return fail("relay_bad_response", "The HSP relay did not name its router address.");
    if (!escrow || !isAddressEqual(escrow, config.escrow)) return fail("relay_wrong_escrow", "The HSP relay pays into a different escrow than this app expects.");
    router = found;
    return { ok: true, value: found };
  }

  return {
    mode: "live",
    routerAddress,

    async createOrder({ promise, priceUsd }) {
      const who = await routerAddress();
      if (!who.ok) return who;
      if (!isAddressEqual(promise.seller, who.value)) return fail("router_mismatch", "The promise names a different router than the relay's.");
      const reply = await call("POST", "/v1/orders", { priceUsd, promise: relayPromiseInput(promise) });
      if ("ok" in reply) return reply;
      if (reply.status !== 201) return relayError(reply);
      const flow = record(reply.body.flow);
      const signed = promiseFromJson(flow?.promise);
      if (!flow || !signed || !isFlowId(flow.flow_id)) return fail("relay_bad_response", "The HSP relay's order is malformed.");
      const ours = promiseHash(promise);
      if (promiseHash(signed) !== ours || !same(String(flow.promise_hash ?? ""), ours)) return fail("relay_promise_mismatch", "The relay signed a different promise than the one sold.");
      if (!(await verifyPromiseSignature(signed, flow.promise_signature, who.value))) return fail("router_signature_invalid", "The router's signature on the promise does not check out.");
      const orderId = hex32(flow.order_id);
      if (!orderId || orderId !== orderIdForFlow(flow.flow_id)) return fail("relay_order_id", "The relay's escrow order id does not follow its rule.");
      // The payment cap is the fee in the token's own decimals, read from the chain. The relay's figure must agree.
      if (flow.decimals !== config.decimals) return fail("relay_bad_response", "The relay names different token decimals than the chain.");
      const priceRaw = priceToRaw(priceUsd, config.decimals);
      if (priceRaw === null) return fail("relay_bad_response", "The order price is not a fee this server can check.");
      const signature = typeof flow.promise_signature === "string" ? (flow.promise_signature as Hex) : null;
      const known: FlowKnown = {
        flowId: flow.flow_id,
        orderId,
        promiseHash: ours,
        priceUsd,
        priceRaw: priceRaw.toString(),
        decimals: config.decimals,
        payTo: config.escrow,
        chainId: config.chainId,
        network: short(flow.network, 40) ?? "",
        token: config.token,
        routerAddress: who.value,
        promiseSignature: signature,
        payer: null,
        amountRaw: null,
        simStage: null,
      };
      const view = readFlow(flow, known);
      if (!view) return fail("relay_wrong_escrow", "The relay's order pays a different escrow, chain or token than this app expects.");
      return { ok: true, value: view };
    },

    async prepare(known, payer) {
      if (!knownIsOurs(known)) return fail("unknown_flow", "This payment is not one of this relay's.");
      const reply = await call("POST", `/v1/orders/${encodeURIComponent(known.flowId)}/prepare`, { payer });
      if ("ok" in reply) return reply;
      if (reply.status !== 200) return relayError(reply);
      const b = reply.body;
      const payTo = addr(b.pay_to);
      const total = digits(b.token_total_raw);
      const confirmPayer = addr(b.payer);
      if (!payTo || !total || !confirmPayer || !isAddressEqual(payTo, config.escrow) || !isAddressEqual(confirmPayer, payer)) {
        return fail("relay_bad_response", "The relay's payment request does not match this order.");
      }
      // The range is the route fee's in the token's decimals (read from the chain), computed here: never taken from the
      // carried payment state alone, even though that state is signed.
      const fee = priceToRaw(ROUTE_FEE_USD, config.decimals);
      if (fee === null || known.priceRaw !== fee.toString()) return fail("payment_wrong_amount", "The payment is not for the route fee.");
      if (!feeInRange(BigInt(total), config.decimals)) {
        return fail("payment_wrong_amount", "HSP asks for an amount more than 1% away from the route fee; nothing to sign.");
      }
      const typed = walletTypedData(b.eip712);
      const problem = checkPaymentTypedData(typed, { chainId: config.chainId, token: config.token, payer, escrow: config.escrow, value: total, nowSec: nowSec() });
      if (problem) return fail(problem, "The payment authorization is not exactly this order's transfer; nothing to sign.");
      const { domain, types, primaryType, message } = record(typed)!;
      return {
        ok: true,
        value: {
          prepared: {
            payTo,
            payer,
            amountRaw: total,
            decimals: known.decimals,
            quoteExpiresAt: short(b.quote_expires_at, 40),
            balanceSufficient: typeof b.balance_sufficient === "boolean" ? b.balance_sufficient : null,
            typedData: { domain, types, primaryType, message },
          },
          known: { ...known, payer, amountRaw: total },
        },
      };
    },

    async finalize(known, signature, confirmed) {
      if (!knownIsOurs(known)) return fail("unknown_flow", "This payment is not one of this relay's.");
      if (!known.payer || !known.amountRaw) return fail("wrong_stage", "Prepare the payment first.");
      if (!isAddressEqual(confirmed.payer, known.payer) || confirmed.amountRaw !== known.amountRaw || !isAddressEqual(confirmed.payTo, config.escrow)) {
        return fail("confirmation_mismatch", "The confirmed values differ from the prepared payment.");
      }
      const reply = await call("POST", `/v1/orders/${encodeURIComponent(known.flowId)}/finalize`, {
        signature,
        confirmed: { pay_to: confirmed.payTo, payer: confirmed.payer, token_total_raw: confirmed.amountRaw },
      });
      if ("ok" in reply) return reply;
      if (reply.status !== 200) return relayError(reply);
      const c = record(reply.body.confirm);
      const payTo = addr(c?.pay_to);
      const payer = addr(c?.payer);
      const total = digits(c?.token_total_raw);
      if (!payTo || !payer || total !== known.amountRaw || !isAddressEqual(payTo, config.escrow) || !isAddressEqual(payer, known.payer)) {
        return fail("relay_bad_response", "The relay's confirmation does not match the prepared payment.");
      }
      return { ok: true, value: { confirm: { payTo, payer, amountRaw: total }, known } };
    },

    async submit(known, confirmed) {
      if (!knownIsOurs(known)) return fail("unknown_flow", "This payment is not one of this relay's.");
      if (!known.payer || !known.amountRaw) return fail("wrong_stage", "Prepare the payment first.");
      if (!isAddressEqual(confirmed.payer, known.payer) || confirmed.amountRaw !== known.amountRaw || !isAddressEqual(confirmed.payTo, config.escrow)) {
        return fail("confirmation_mismatch", "The confirmed values differ from the prepared payment.");
      }
      const reply = await call("POST", `/v1/orders/${encodeURIComponent(known.flowId)}/submit`, {
        confirmed: { pay_to: confirmed.payTo, payer: confirmed.payer, token_total_raw: confirmed.amountRaw },
      });
      if ("ok" in reply) return reply;
      if (reply.status !== 202 && reply.status !== 200) return relayError(reply);
      const view = readFlow(reply.body.flow, known);
      return view ? { ok: true, value: view } : fail("relay_bad_response", "The relay's payment state does not match this order.");
    },

    async status(known, refresh) {
      if (!knownIsOurs(known)) return fail("unknown_flow", "This payment is not one of this relay's.");
      const reply = await call("GET", `/v1/orders/${encodeURIComponent(known.flowId)}${refresh ? "?refresh=1" : ""}`);
      if ("ok" in reply) return reply;
      if (reply.status !== 200) return relayError(reply);
      const view = readFlow(reply.body.flow, known);
      return view ? { ok: true, value: view } : fail("relay_bad_response", "The relay's payment state does not match this order.");
    },
  };
}

// ---------------------------------------------------------------- simulated

export const SIMULATED_DOMAIN = { name: "DeSpell HSP simulation (no value)", version: "1" } as const;
export const SIMULATED_TYPES = {
  SimulatedHspPayment: [
    { name: "flowId", type: "string" },
    { name: "orderId", type: "bytes32" },
    { name: "payer", type: "address" },
    { name: "payTo", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "note", type: "string" },
  ],
} as const;
export const SIMULATED_NOTE = "Simulated HSP payment. This signature moves nothing.";

/** The default HSP QA settlement network (the HSP guide's default): Ethereum Sepolia, Circle test USDC. Shown only. */
export const SIMULATED_SETTLEMENT = { chainId: 11155111, network: "sepolia", token: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address, decimals: 6 } as const;

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

export function createSimulatedHspClient(options: { routerAddress?: Address; payTo?: Address; nowSec?: () => number } = {}): HspClient {
  const nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const router = options.routerAddress ?? ZERO_ADDRESS;
  const payTo = options.payTo ?? ZERO_ADDRESS;

  function typedFor(known: FlowKnown, payer: Address) {
    return {
      domain: SIMULATED_DOMAIN,
      types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }], ...SIMULATED_TYPES },
      primaryType: "SimulatedHspPayment" as const,
      message: { flowId: known.flowId, orderId: known.orderId, payer, payTo: known.payTo, amount: known.priceRaw, note: SIMULATED_NOTE },
    };
  }

  /** The payment as a card shows it, from the carried state alone. */
  function view(known: FlowKnown): HspFlow {
    const submitted = known.simStage === "submitted";
    return {
      flowId: known.flowId,
      orderId: known.orderId,
      stage: known.simStage ?? "created",
      payTo: known.payTo,
      chainId: known.chainId,
      network: known.network,
      token: known.token,
      decimals: known.decimals,
      priceUsd: known.priceUsd,
      promiseHash: known.promiseHash,
      promiseSignature: null,
      routerAddress: known.routerAddress,
      payer: known.payer,
      amountRaw: known.amountRaw,
      payment: submitted ? { status: "payment-safe", attributionVerified: true, txHash: null, statusReason: null } : null,
      registered: submitted,
      register: null,
      pendingLabel: null,
      pollingStopped: false,
    };
  }

  function isSimulated(known: FlowKnown): boolean {
    return known.simStage !== null && known.orderId === orderIdForFlow(known.flowId);
  }

  return {
    mode: "simulated",
    async routerAddress() {
      return { ok: true, value: router };
    },
    async createOrder({ promise, priceUsd, flowSeed }) {
      if (!isAddressEqual(promise.seller, router)) return fail("router_mismatch", "The promise names a different router.");
      const priceRaw = priceToRaw(priceUsd, SIMULATED_SETTLEMENT.decimals);
      if (priceRaw === null) return fail("bad_price", "The price must look like 0.10.");
      const flowId = `sim_${flowSeed && /^[0-9a-f]{24,}$/u.test(flowSeed) ? flowSeed.slice(0, 24) : randomBytes(12).toString("hex")}`;
      const known: FlowKnown = {
        flowId,
        orderId: orderIdForFlow(flowId),
        promiseHash: promiseHash(promise),
        priceUsd,
        priceRaw: priceRaw.toString(),
        decimals: SIMULATED_SETTLEMENT.decimals,
        payTo,
        chainId: SIMULATED_SETTLEMENT.chainId,
        network: SIMULATED_SETTLEMENT.network,
        token: SIMULATED_SETTLEMENT.token,
        routerAddress: router,
        promiseSignature: null,
        payer: null,
        amountRaw: null,
        simStage: "created",
      };
      return { ok: true, value: { flow: view(known), known } };
    },
    async prepare(known, payer) {
      if (!isSimulated(known)) return fail("unknown_flow", "This is not a simulated payment.");
      if (known.simStage === "finalized" || known.simStage === "submitted") return fail("already_submitted", "This payment was already submitted.");
      if (isAddressEqual(payer, known.payTo)) return fail("bad_payer", "The payer must not be the escrow.");
      const next: FlowKnown = { ...known, payer, amountRaw: known.priceRaw, simStage: "prepared" };
      return {
        ok: true,
        value: {
          prepared: {
            payTo: known.payTo,
            payer,
            amountRaw: known.priceRaw,
            decimals: known.decimals,
            quoteExpiresAt: new Date((nowSec() + 300) * 1000).toISOString(),
            balanceSufficient: true,
            typedData: typedFor(known, payer),
          },
          known: next,
        },
      };
    },
    async finalize(known, signature, confirmed) {
      if (!isSimulated(known)) return fail("unknown_flow", "This is not a simulated payment.");
      if (!known.payer || !known.amountRaw || known.simStage === "created") return fail("wrong_stage", "Prepare the payment first.");
      if (!isAddressEqual(confirmed.payer, known.payer) || confirmed.amountRaw !== known.amountRaw || !isAddressEqual(confirmed.payTo, known.payTo)) {
        return fail("confirmation_mismatch", "The confirmed values differ from the prepared payment.");
      }
      if (!isHex(signature, { strict: true }) || size(signature) !== 65) return fail("bad_signature", "The signature must be 65 bytes of hex.");
      let signer: Address;
      try {
        const typed = typedFor(known, known.payer);
        signer = await recoverTypedDataAddress({
          domain: SIMULATED_DOMAIN,
          types: SIMULATED_TYPES,
          primaryType: "SimulatedHspPayment",
          message: { ...typed.message, amount: BigInt(known.amountRaw) },
          signature,
        });
      } catch {
        return fail("bad_signature", "The signature could not be checked.");
      }
      if (!isAddressEqual(signer, known.payer)) return fail("signature_not_from_payer", "The signature is not from the paying wallet.");
      const next: FlowKnown = known.simStage === "submitted" ? known : { ...known, simStage: "finalized" };
      return { ok: true, value: { confirm: { payTo: known.payTo, payer: known.payer, amountRaw: known.amountRaw }, known: next } };
    },
    async submit(known, confirmed) {
      if (!isSimulated(known)) return fail("unknown_flow", "This is not a simulated payment.");
      if (!known.payer || !known.amountRaw || (known.simStage !== "finalized" && known.simStage !== "submitted")) return fail("wrong_stage", "Finalize the payment first.");
      if (!isAddressEqual(confirmed.payer, known.payer) || confirmed.amountRaw !== known.amountRaw) {
        return fail("confirmation_mismatch", "The confirmed values differ from the prepared payment.");
      }
      const next: FlowKnown = { ...known, simStage: "submitted" };
      return { ok: true, value: { flow: view(next), known: next } };
    },
    async status(known) {
      if (!isSimulated(known)) return fail("unknown_flow", "This is not a simulated payment.");
      return { ok: true, value: { flow: view(known), known } };
    },
  };
}

/** The payment is confirmed and attributed, and the escrow order is registered for it. */
export function paymentReady(flow: HspFlow): boolean {
  const p = flow.payment;
  return !!p && (p.status === "payment-safe" || p.status === "payment-finalized") && p.attributionVerified === true && flow.registered && !!flow.payer;
}
