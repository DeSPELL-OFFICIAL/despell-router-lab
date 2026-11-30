/*
  The relay's payment flow. The app never calls HSP; it calls this service
  over HTTP (http.ts), and this service calls HSP's MCP tools.

    open the order      sign the promise with the router key -> cart -> create_order
    prepare             prepare_payment; the app shows pay-to, payer and amount to the person
    sign                in the person's wallet (the relay only receives the signature)
    finalize            finalize_payment; the app sends back the three values it showed
    submit              submit_payment, after the person confirms again
    query               query_payment every 15 seconds; at payment-safe or later with
                        attribution_verified true, the escrow `register` once

  What the relay holds to (it does not replace the person's confirmation):
  - The seller (the promise's `seller`, the address the escrow pays) is the
    router key's address and the pay-to address is the configured escrow. The
    caller cannot change either.
  - A `prepare_payment` answer whose pay-to, payer, amount or signing data do
    not fit this order never reaches the app. Only eip3009 is taken (permit2
    signs no recipient), and `token_total_raw` must be within 1% of the order
    price in the token's units.
  - Finalize and submit carry back the three values the person saw; they must
    equal the stored ones. The signature is 65 bytes and recovers to the
    payer, and the payer's balance must cover `token_total_raw`.
  - An expired quote (or HSP's 30043) needs a new prepare and a new signature;
    an old signature is never sent.
  - An uncertain submit is not repeated: the same payment is queried instead,
    and no new order is opened. It is prepared again only once its signed
    authorization can never land (authorizationDead).
  - Prepare, finalize, submit and query run one at a time per flow. Submit
    writes `submitting` to disk before calling HSP and takes no prepare after
    that. After waiting on HSP, the latest record on disk is read again and
    only the changed fields are written over it.
  - The submit answer's status and attribution are not trusted: only
    `query_payment` decides the register.
  - HSP's free text is cut to 200 characters inside `{ untrusted_text }`, and
    `payment_url` is kept only when it is https.
*/

import { getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress, size, type Address, type Hex, type LocalAccount, type TypedDataDefinition } from "viem";
import { orderIdForFlow, isFlowId } from "../src/hsp.ts";
import { PROMISE_DOMAIN, PROMISE_PRIMARY_TYPE, PROMISE_TYPES, promiseHash, promiseToJson, promiseTypedData } from "../src/promise.ts";
import type { FlowRecord, FlowStage, FlowStore } from "./flow-store.ts";
import { HspRpcError, HspToolError, HspTransportError, markNotSent, sentNothing, type HspMcp, type McpTool } from "./mcp-client.ts";
import {
  HSP_QUOTE_EXPIRED_CODE,
  HSP_TOOL_NAMES,
  buildCartMandate,
  fitArgsToSchema,
  missingHspTools,
  newCartIds,
  parseUsdPrice,
  readChainConfig,
  selectChainEntry,
  type ChainConfigEntry,
} from "./hsp-tools.ts";
import {
  PENDING_LABEL,
  QUERY_INTERVAL_MS,
  autoQueryIntervalMs,
  isPendingConfirmation,
  isStopPhase,
  paymentAllowsRegister,
  readQueriedPayment,
} from "./payment-status.ts";
import { parsePromiseInput } from "./promise-input.ts";
import { RegistrarNotReady, registerOnce, registrarReadiness, type EscrowChain } from "./registrar.ts";
import { safeErrorText, untrustedText } from "./safe-error.ts";

export type ServiceResult = { status: number; body: Record<string, unknown> };

export type RelayServiceDeps = {
  hsp: HspMcp;
  store: FlowStore;
  /** Null until the settlement RPC and escrow are set; then no order is opened. */
  chain: EscrowChain | null;
  escrow: Address | null;
  routerAccount: LocalAccount;
  registrarAddress: Address;
  merchantName: string;
  clock?: () => number;
  log?: (event: Record<string, unknown>) => void;
};

const TOOL_CACHE_MS = 10 * 60_000;
/** Flows never submitted are dropped from the ledger this long after they were opened (their promise has lapsed). */
export const UNSUBMITTED_KEEP_MS = 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
const UNSUBMITTED_STAGES: ReadonlySet<FlowStage> = new Set<FlowStage>(["created", "prepared", "quote-expired", "finalized"]);
const POLL_BATCH = 10;

function fail(status: number, error: string, message: string, extra: Record<string, unknown> = {}): ServiceResult {
  return { status, body: { ok: false, error, message, ...extra } };
}

function ok(status: number, body: Record<string, unknown>): ServiceResult {
  return { status, body: { ok: true, ...body } };
}

/** An HSP failure as an answer. `message` is ours; HSP's own text goes only into `hsp_message` as untrusted text. */
function hspFailure(error: unknown): ServiceResult {
  if (error instanceof HspTransportError) {
    const unavailable = error.kind === "blocked" || error.kind === "forbidden" || error.kind === "network" || error.kind === "timeout";
    return fail(unavailable ? 503 : 502, unavailable ? "hsp_unavailable" : "hsp_transport", error.message, {
      hsp_kind: error.kind,
      hsp_message: untrustedText(error.detail),
    });
  }
  if (error instanceof HspToolError) {
    return fail(502, "hsp_tool_error", `HSP ${error.tool} did not succeed`, { tool: error.tool, gateway_code: error.gatewayCode, hsp_message: untrustedText(error.message) });
  }
  if (error instanceof HspRpcError) {
    return fail(502, "hsp_rpc_error", "HSP answered with a JSON-RPC error", { rpc_code: error.code, hsp_message: untrustedText(error.message) });
  }
  throw error;
}

function httpsUrlOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Is `token_total_raw` within 1% of the order price (USD, two decimals) in the token's units? */
export function totalMatchesPrice(totalRaw: string, priceUsd: string, decimals: number): boolean {
  const [whole = "0", fraction = ""] = priceUsd.split(".");
  const cents = BigInt(whole) * 100n + BigInt((fraction + "00").slice(0, 2));
  const expected = (cents * 10n ** BigInt(decimals)) / 100n;
  if (expected <= 0n) return false;
  const total = BigInt(totalRaw);
  const diff = total > expected ? total - expected : expected - total;
  return diff * 100n <= expected;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rawAmountOf(value: unknown): string | null {
  if (typeof value === "string" && /^[0-9]{1,78}$/u.test(value)) return BigInt(value).toString();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function sameAddress(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || !isAddress(a, { strict: false }) || !isAddress(b, { strict: false })) return false;
  return isAddressEqual(a, b);
}

function bigintOf(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^(0x[0-9a-fA-F]+|[0-9]{1,78})$/u.test(value)) return BigInt(value);
  return null;
}

type TypedDataInput = { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };

function readTypedData(raw: unknown): TypedDataInput | null {
  const r = asRecord(raw);
  if (!r) return null;
  const domain = asRecord(r.domain);
  const types = asRecord(r.types) as Record<string, { name: string; type: string }[]> | null;
  const message = asRecord(r.message);
  if (!domain || !types || !message || typeof r.primaryType !== "string" || !Array.isArray(types[r.primaryType])) return null;
  return { domain, types, primaryType: r.primaryType, message };
}

/** viem takes integer fields as bigint: decimal text in the schema's integer fields is converted, the rest kept. */
function normalizeStruct(types: TypedDataInput["types"], type: string, value: unknown): unknown {
  if (type.endsWith("]")) {
    const inner = type.slice(0, type.lastIndexOf("["));
    return Array.isArray(value) ? value.map((item) => normalizeStruct(types, inner, item)) : value;
  }
  if (/^u?int[0-9]*$/u.test(type)) return bigintOf(value) ?? value;
  const fields = types[type];
  const record = asRecord(value);
  if (!fields || !record) return value;
  const out: Record<string, unknown> = { ...record };
  for (const field of fields) out[field.name] = normalizeStruct(types, field.type, record[field.name]);
  return out;
}

function viemTypedData(data: TypedDataInput): TypedDataDefinition {
  const domain: Record<string, unknown> = { ...data.domain };
  if (domain.chainId !== undefined) domain.chainId = bigintOf(domain.chainId) ?? domain.chainId;
  return {
    domain,
    types: data.types,
    primaryType: data.primaryType,
    message: normalizeStruct(data.types, data.primaryType, data.message) as Record<string, unknown>,
  } as unknown as TypedDataDefinition;
}

/**
  Is the `prepare_payment` signing data this order's? Another chain, token, recipient or amount never reaches the
  app. Only eip3009 (`TransferWithAuthorization`), whose signed message names the recipient.
*/
function checkEip712(data: TypedDataInput, flow: FlowRecord, payer: string, totalRaw: string): { ok: true } | { ok: false; error: string } {
  const chainId = bigintOf(data.domain.chainId);
  if (chainId === null || chainId !== BigInt(flow.chainId)) return { ok: false, error: "eip712 domain chainId is not the settlement chain" };
  if (data.primaryType !== "TransferWithAuthorization") return { ok: false, error: "only eip3009 TransferWithAuthorization is signed" };
  if (!sameAddress(data.domain.verifyingContract, flow.tokenAddress)) return { ok: false, error: "eip712 verifyingContract is not the order token" };
  if (!sameAddress(data.message.from, payer)) return { ok: false, error: "eip712 from is not the payer" };
  if (!sameAddress(data.message.to, flow.payTo)) return { ok: false, error: "eip712 to is not the escrow" };
  if (bigintOf(data.message.value) !== BigInt(totalRaw)) return { ok: false, error: "eip712 value is not token_total_raw" };
  return { ok: true };
}

type Confirmed = { pay_to: string; payer: string; token_total_raw: string };

function readConfirmed(raw: unknown): Confirmed | null {
  const r = asRecord(raw);
  if (!r) return null;
  const payTo = textOf(r.pay_to);
  const payer = textOf(r.payer);
  const total = rawAmountOf(r.token_total_raw);
  if (!payTo || !payer || !total) return null;
  return { pay_to: payTo, payer, token_total_raw: total };
}

function confirmedMatches(confirmed: Confirmed | null, flow: FlowRecord): boolean {
  const prepared = flow.prepared;
  if (!confirmed || !prepared) return false;
  return sameAddress(confirmed.pay_to, flow.payTo) && sameAddress(confirmed.payer, prepared.payer) && confirmed.token_total_raw === prepared.tokenTotalRaw;
}

/**
  Submit errors where HSP certainly did not act: stopped by the relay before sending (tool not listed, or the
  arguments do not fit the live schema), a tool call that never left (listing the tools or joining HSP failed
  first, or calls were paused), JSON-RPC -32602 (arguments) or -32601 (no such method), and 403. Anything else
  (another JSON-RPC error, a tool error, a timeout, a dropped connection, 429, 5xx on the call itself) may have been
  received, so the submit stays "attempted" and the same payment is queried.
*/
function refusedBeforeExecution(error: unknown): boolean {
  if (sentNothing(error)) return true;
  if (error instanceof HspToolError) return error.local;
  if (error instanceof HspRpcError) return error.code === -32602 || error.code === -32601;
  if (error instanceof HspTransportError) return error.kind === "blocked" || error.kind === "forbidden";
  return false;
}

/** Stages from the start of a submit on: no new prepare, finalize or submit; only queries. */
const SUBMIT_STAGES: ReadonlySet<FlowStage> = new Set<FlowStage>(["submitting", "submitted", "submit-uncertain"]);

/** Waited past the signed `validBefore`: clock differences, and a block just mined. */
export const AUTHORIZATION_EXPIRY_MARGIN_SEC = 60n;

/** The signed EIP-3009 authorization of a flow (who, nonce, when it stops being usable), or null if it cannot be read. */
function signedAuthorization(flow: FlowRecord): { from: Address; nonce: Hex; deadline: bigint } | null {
  const data = readTypedData(flow.prepared?.eip712);
  const validBefore = data ? bigintOf(data.message.validBefore) : null;
  const from = data?.message.from;
  const nonce = data?.message.nonce;
  if (validBefore === null || typeof from !== "string" || !isAddress(from, { strict: false })) return null;
  if (typeof nonce !== "string" || !isHex(nonce, { strict: true }) || size(nonce) !== 32) return null;
  return { from: getAddress(from), nonce, deadline: validBefore + AUTHORIZATION_EXPIRY_MARGIN_SEC };
}

/**
  Is a submitted payment still worth asking HSP about? Until a stop state, yes. At payment-safe or payment-finalized,
  until the register can be pinned: HSP may report the stop state before it fills `tx_signature` and
  `to_pay_address`, or before attribution turns true, and nothing else would ever look again. payment-failed, or a
  register already pinned (or refused), ends the asking.
*/
export function wantsQuery(flow: FlowRecord): boolean {
  if (!SUBMIT_STAGES.has(flow.stage)) return false;
  const payment = flow.payment;
  if (!payment || !isStopPhase(payment.phase)) return true;
  if (payment.phase === "failed" || flow.register !== null) return false;
  return !payment.txHash || !payment.payTo || payment.attributionVerified !== true;
}

export function createRelayService(deps: RelayServiceDeps) {
  const clock = deps.clock ?? Date.now;
  const log = deps.log ?? (() => {});
  let toolCache: { tools: McpTool[]; at: number } | null = null;
  let registerLock: Promise<unknown> = Promise.resolve();
  let polling = false;
  let lastPrune = 0;
  const pendingLogged = new Set<string>();
  const notReadyLogged = new Map<string, string>();
  const flowQueues = new Map<string, Promise<unknown>>();
  const registering = new Map<string, Promise<FlowRecord>>();

  function withRegisterLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = registerLock.then(fn, fn);
    registerLock = run.catch(() => {});
    return run;
  }

  /** One flow's prepare, finalize, submit and query run in a line: the next reads the disk only after the last ends. */
  function withFlowLock<T>(flowId: string, fn: () => Promise<T>): Promise<T> {
    const previous = flowQueues.get(flowId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    flowQueues.set(flowId, tail);
    void tail.then(() => {
      if (flowQueues.get(flowId) === tail) flowQueues.delete(flowId);
    });
    return run;
  }

  /** Reads the latest record on disk again and writes only the changed fields over it. */
  function update(flowId: string, change: (latest: FlowRecord) => FlowRecord): FlowRecord {
    const latest = deps.store.get(flowId);
    if (!latest) throw new Error("flow record disappeared");
    const next = change(latest);
    deps.store.put(next);
    return next;
  }

  async function tools(force = false): Promise<McpTool[]> {
    if (!force && toolCache && clock() - toolCache.at < TOOL_CACHE_MS) return toolCache.tools;
    const list = await deps.hsp.listTools();
    toolCache = { tools: list, at: clock() };
    return list;
  }

  /** Calls a tool by its live listing and schema. A tool not listed, or arguments that do not fit, are not sent. */
  async function call(name: (typeof HSP_TOOL_NAMES)[number], args: Record<string, unknown>): Promise<unknown> {
    let list: McpTool[];
    try {
      list = await tools();
    } catch (error) {
      // Listing failed: the tool call itself never left.
      markNotSent(error);
      throw error;
    }
    const tool = list.find((t) => t.name === name);
    if (!tool) throw new HspToolError(name, `HSP does not list the ${name} tool`, null, null, true);
    const fitted = fitArgsToSchema(tool, args);
    if (!fitted.ok) throw new HspToolError(name, fitted.problems.join("; "), null, null, true);
    return deps.hsp.callTool(name, fitted.args);
  }

  async function selectedEntry(chain: EscrowChain): Promise<{ ok: true; entry: ChainConfigEntry } | { ok: false; result: ServiceResult }> {
    const raw = await call("get_chain_config", {});
    const { entries } = readChainConfig(raw);
    const [chainId, token] = await Promise.all([chain.chainId(), chain.escrowToken()]);
    const picked = selectChainEntry(entries, { chainId, tokenAddress: token });
    if (!picked.ok) return { ok: false, result: fail(409, "chain_config_mismatch", picked.error, { entries: entries.length }) };
    const decimals = await chain.tokenDecimals(token);
    if (decimals !== picked.entry.decimals) {
      return { ok: false, result: fail(409, "chain_config_mismatch", "get_chain_config names other decimals than the token's decimals() on chain") };
    }
    return picked;
  }

  function summary(flow: FlowRecord): Record<string, unknown> {
    const now = clock();
    const pending = isPendingConfirmation(flow.submittedAt, now, flow.payment?.phase ?? null);
    return {
      flow_id: flow.flowId,
      payment_request_id: flow.paymentRequestId,
      payment_url: flow.paymentUrl,
      order_id: flow.orderId,
      stage: flow.stage,
      merchant_name: flow.merchantName,
      pay_to: flow.payTo,
      escrow: flow.payTo,
      network: flow.network,
      chain_id: flow.chainId,
      token: flow.tokenAddress,
      coin: flow.coin,
      decimals: flow.decimals,
      protocol: flow.protocol,
      price_usd: flow.priceUsd,
      promise: flow.promise,
      promise_hash: flow.promiseHash,
      promise_signature: flow.promiseSignature,
      router_address: flow.routerAddress,
      prepared: flow.prepared ? { payer: flow.prepared.payer, token_total_raw: flow.prepared.tokenTotalRaw, quote_expires_at: flow.prepared.quoteExpiresAt } : null,
      submitted_at: flow.submittedAt ? new Date(flow.submittedAt).toISOString() : null,
      payment: flow.payment
        ? {
            status: flow.payment.status,
            attribution_verified: flow.payment.attributionVerified,
            tx_hash: flow.payment.txHash,
            status_reason: untrustedText(flow.payment.statusReason),
            last_query_at: flow.payment.lastQueryAt ? new Date(flow.payment.lastQueryAt).toISOString() : null,
          }
        : null,
      pending_confirmation: pending,
      pending_label: pending ? PENDING_LABEL : null,
      polling_stopped: wantsQuery(flow) && autoQueryIntervalMs(flow.submittedAt, now) === null,
      register: flow.register
        ? {
            state: flow.register.state,
            order_id: flow.register.orderId,
            buyer: flow.register.buyer,
            seller: flow.register.seller,
            amount: flow.register.amount,
            promise_hash: flow.register.promiseHash,
            deadline: flow.register.deadline,
            payment_tx: flow.register.paymentTx,
            tx_hash: flow.register.txHash,
            block_number: flow.register.blockNumber,
            reason: flow.register.reason,
          }
        : null,
    };
  }

  function quoteExpired(flow: FlowRecord): boolean {
    if (!flow.prepared) return true;
    const at = Date.parse(flow.prepared.quoteExpiresAt);
    return !Number.isFinite(at) || clock() >= at;
  }

  function markQuoteExpired(flowId: string): ServiceResult {
    const next = update(flowId, (latest) => ({ ...latest, stage: "quote-expired", finalized: null, submittedAt: null }));
    log({ event: "quote_expired", flow_id: flowId });
    return fail(409, "quote_expired", "the quote expired or HSP returned 30043; call prepare again and sign the new data", { flow: summary(next) });
  }

  /**
    Registers the flow's escrow order if it is due. One run per flow at a time: a second call while one is queued or
    running gets that run (the app's status polling and the timer both ask). Runs for different flows queue behind one
    register lock, since a run may wait minutes for its receipt.
  */
  function maybeRegister(flow: FlowRecord, { manual = false } = {}): Promise<FlowRecord> {
    if (!deps.chain || !flow.payment || !paymentAllowsRegister(flow.payment)) return Promise.resolve(flow);
    const state = flow.register?.state ?? null;
    if (state === "confirmed" || state === "refused") return Promise.resolve(flow);
    if (state === "failed" && !manual) return Promise.resolve(flow);
    const running = registering.get(flow.flowId);
    if (running) return running;
    const chain = deps.chain;
    const run = withRegisterLock(async () => {
      const fresh = deps.store.get(flow.flowId) ?? flow;
      try {
        const next = await registerOnce(fresh, { store: deps.store, chain, registrar: deps.registrarAddress, nowMs: clock() });
        if (next.register?.state !== fresh.register?.state) {
          log({ event: "register", flow_id: flow.flowId, state: next.register?.state, tx_hash: next.register?.txHash ?? null, reason: next.register?.reason ?? null });
        }
        return next;
      } catch (error) {
        const message = safeErrorText(error);
        if (notReadyLogged.get(flow.flowId) !== message) {
          notReadyLogged.set(flow.flowId, message);
          log({ event: error instanceof RegistrarNotReady ? "register_not_ready" : "register_error", flow_id: flow.flowId, message });
        }
        return deps.store.get(flow.flowId) ?? fresh;
      }
    }).finally(() => registering.delete(flow.flowId));
    registering.set(flow.flowId, run);
    return run;
  }

  function queryArgs(tool: McpTool | undefined, flow: FlowRecord): Record<string, unknown> {
    const properties = asRecord(asRecord(tool?.inputSchema)?.properties) ?? {};
    const byFlow = "flow_id" in properties || !("payment_request_id" in properties);
    return byFlow
      ? { flow_id: flow.flowId, expected_merchant_name: flow.merchantName }
      : { payment_request_id: flow.paymentRequestId, expected_merchant_name: flow.merchantName };
  }

  /** One `query_payment` (inside the flow lock), when the payment still needs one and not within 15 seconds of the last. */
  async function queryOnce(flowId: string): Promise<ServiceResult> {
    const flow = deps.store.get(flowId);
    if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
    if (!wantsQuery(flow)) return ok(200, { flow: summary(flow) });
    if (flow.payment && clock() - flow.payment.lastQueryAt < QUERY_INTERVAL_MS) return ok(200, { flow: summary(flow) });
    return queryAndStore(flow);
  }

  /** Is the signed authorization past its deadline on the relay's own clock? Asked before anything is read. */
  function authorizationLapsed(flow: FlowRecord): boolean {
    const signed = signedAuthorization(flow);
    return signed !== null && BigInt(Math.floor(clock() / 1000)) > signed.deadline;
  }

  /**
    Can the signed authorization never land any more? That is what makes a new prepare safe (the payer cannot be
    charged twice): the relay's clock and the settlement chain's latest block are both past `validBefore` plus a
    minute, and at that block the token says the authorization was neither used nor cancelled. The chain, the escrow's
    token and its registrar must still be this flow's. Anything that cannot be read counts as no.
  */
  async function authorizationDead(flow: FlowRecord): Promise<boolean> {
    const signed = signedAuthorization(flow);
    if (!signed || !deps.chain || !authorizationLapsed(flow)) return false;
    const token = flow.tokenAddress as Address;
    try {
      if (await registrarReadiness(deps.chain, { chainId: flow.chainId, token, registrar: deps.registrarAddress })) return false;
      const state = await deps.chain.authorization(token, signed.from, signed.nonce);
      return state.used === false && state.blockTimestamp > signed.deadline;
    } catch {
      return false;
    }
  }

  /**
    Calls `query_payment` and writes the result over the latest record (only inside the flow lock). An uncertain
    submit becomes `submitted` once the query shows anything but payment-required. If HSP still says payment-required
    and the signed authorization can never land any more, it becomes `quote-expired`: a new prepare and signature.
  */
  async function queryAndStore(flow: FlowRecord): Promise<ServiceResult> {
    const flowId = flow.flowId;
    let raw: unknown;
    try {
      const list = await tools();
      raw = await call("query_payment", queryArgs(list.find((t) => t.name === "query_payment"), flow));
    } catch (error) {
      // A failed query says nothing about the payment: shown as it is, both ids kept.
      const failed = hspFailure(error);
      return { status: failed.status, body: { ...failed.body, flow: summary(flow) } };
    }
    const queried = readQueriedPayment(raw);
    if (queried.flowId && queried.flowId !== flow.flowId) return fail(502, "query_flow_mismatch", "query_payment answered for another flow", { flow: summary(flow) });
    const now = clock();
    const isUncertain = (record: FlowRecord) => record.stage === "submit-uncertain" || record.stage === "submitting";
    const dead = isUncertain(flow) && queried.status === "payment-required" ? await authorizationDead(flow) : false;
    const next = update(flowId, (latest) => {
      const uncertain = isUncertain(latest);
      const lost = uncertain && dead;
      const stage: FlowStage = lost ? "quote-expired" : uncertain && queried.status && queried.status !== "payment-required" ? "submitted" : latest.stage;
      return {
        ...latest,
        stage,
        ...(lost ? { finalized: null, submittedAt: null } : {}),
        payment: {
          status: queried.status,
          phase: queried.phase,
          attributionVerified: queried.attributionVerified,
          txHash: queried.txHash,
          payer: queried.payer,
          payTo: queried.payTo,
          tokenAddress: queried.tokenAddress,
          statusReason: queried.statusReason,
          lastQueryAt: now,
        },
      };
    });
    if (next.stage === "quote-expired") log({ event: "submit_never_landed", flow_id: flowId });
    if (flow.payment?.status !== queried.status) log({ event: "payment_status", flow_id: flowId, status: queried.status, attribution_verified: queried.attributionVerified });
    return ok(200, { flow: summary(next) });
  }

  /**
    The query inside the flow lock, the register outside it (it has its own lock). The register looks only at this
    query. An HTTP caller (`background`) is answered without waiting for the register, which may wait minutes for its
    receipt: the app asks again every few seconds and would time out first.
  */
  async function refresh(flowId: string, { background = false } = {}): Promise<ServiceResult> {
    const result = await withFlowLock(flowId, () => queryOnce(flowId));
    if (result.status !== 200) return result;
    const latest = deps.store.get(flowId);
    if (!latest) return result;
    const registered = maybeRegister(latest);
    const after = background ? latest : await registered;
    return ok(200, { flow: summary(after) });
  }

  return {
    async listTools(): Promise<ServiceResult> {
      try {
        const list = await tools(true);
        const missing = missingHspTools(list);
        log({ event: "hsp_tools", count: list.length, missing });
        return ok(200, { tools: list.map((t) => t.name), expected: HSP_TOOL_NAMES, missing, all_present: missing.length === 0 });
      } catch (error) {
        return hspFailure(error);
      }
    },

    async chainConfig(): Promise<ServiceResult> {
      try {
        const raw = await call("get_chain_config", {});
        const { entries, skipped } = readChainConfig(raw);
        let selected: ChainConfigEntry | null = null;
        let selectError: string | null = null;
        if (deps.chain) {
          const [chainId, token] = await Promise.all([deps.chain.chainId(), deps.chain.escrowToken()]);
          const picked = selectChainEntry(entries, { chainId, tokenAddress: token });
          if (picked.ok) selected = picked.entry;
          else selectError = picked.error;
        }
        return ok(200, { raw, entries, skipped, selected, select_error: selectError });
      } catch (error) {
        if (error instanceof HspTransportError || error instanceof HspToolError || error instanceof HspRpcError) return hspFailure(error);
        return fail(503, "settlement_unavailable", `could not read the settlement chain: ${safeErrorText(error)}`);
      }
    },

    /** The router address and promise shape a buyer checks the promise signature with. */
    router(): ServiceResult {
      return ok(200, {
        router_address: deps.routerAccount.address,
        seller: deps.routerAccount.address,
        escrow: deps.escrow,
        merchant_name: deps.merchantName,
        promise_typed_data: { domain: PROMISE_DOMAIN, primaryType: PROMISE_PRIMARY_TYPE, types: PROMISE_TYPES },
      });
    },

    async createOrder(body: unknown): Promise<ServiceResult> {
      const input = asRecord(body);
      if (!input) return fail(400, "bad_request", "body must be a JSON object");
      const price = parseUsdPrice(input.priceUsd);
      if (!price.ok) return fail(400, "bad_price", price.error);
      const nowSec = BigInt(Math.floor(clock() / 1000));
      const parsed = parsePromiseInput(input.promise, { seller: deps.routerAccount.address, nowSec });
      if (!parsed.ok) return fail(400, "bad_promise", parsed.error);
      if (!deps.chain || !deps.escrow) return fail(503, "escrow_not_configured", "set the settlement RPC and escrow address before opening orders");
      const chain = deps.chain;
      const escrow = deps.escrow;
      try {
        const picked = await selectedEntry(chain);
        if (!picked.ok) return picked.result;
        if (picked.entry.protocol !== "eip3009") {
          return fail(409, "protocol_not_supported", "the escrow token pays by permit2; the relay signs eip3009 only (a permit2 signature names no recipient)");
        }
        const notReady = await registrarReadiness(chain, { chainId: picked.entry.chainId, token: picked.entry.tokenAddress, registrar: deps.registrarAddress });
        if (notReady) return fail(503, "registrar_not_ready", notReady);

        const promise = parsed.promise;
        const hash = promiseHash(promise);
        const signature = await deps.routerAccount.signTypedData(promiseTypedData(promise));
        const ids = newCartIds(hash);
        const cart = buildCartMandate({
          cartId: ids.cartId,
          paymentRequestId: ids.paymentRequestId,
          merchantName: deps.merchantName,
          payTo: escrow,
          entry: picked.entry,
          priceUsd: price.value,
          promiseHash: hash,
          cartExpiry: new Date(Number(promise.expiresAt) * 1000),
        });
        const result = asRecord(await call("create_order", { merchant_name: deps.merchantName, pay_to: escrow, cart_mandate: cart }));
        const flowId = textOf(result?.flow_id);
        if (!flowId) return fail(502, "create_order_no_flow", "create_order gave no flow_id");
        if (!isFlowId(flowId)) return fail(502, "create_order_bad_flow_id", "create_order gave a flow_id outside the accepted shape");
        if (deps.store.get(flowId)) return fail(502, "create_order_flow_reused", "create_order returned a flow_id this relay already has");
        const record: FlowRecord = {
          flowId,
          paymentRequestId: textOf(result?.payment_request_id) ?? ids.paymentRequestId,
          paymentUrl: httpsUrlOf(result?.payment_url),
          cartId: ids.cartId,
          orderId: orderIdForFlow(flowId),
          merchantName: deps.merchantName,
          payTo: escrow,
          network: picked.entry.network,
          chainId: picked.entry.chainId,
          tokenAddress: picked.entry.tokenAddress,
          decimals: picked.entry.decimals,
          protocol: picked.entry.protocol,
          coin: picked.entry.coin,
          priceUsd: price.value,
          promise: promiseToJson(promise),
          promiseHash: hash,
          promiseSignature: signature,
          routerAddress: deps.routerAccount.address,
          createdAt: clock(),
          stage: "created",
          prepared: null,
          finalized: null,
          submittedAt: null,
          payment: null,
          register: null,
        };
        deps.store.put(record);
        log({ event: "order_created", flow_id: flowId, payment_request_id: record.paymentRequestId, promise_hash: hash });
        return ok(201, { flow: summary(record) });
      } catch (error) {
        if (error instanceof HspTransportError || error instanceof HspToolError || error instanceof HspRpcError) return hspFailure(error);
        return fail(503, "settlement_unavailable", `could not read the settlement chain: ${safeErrorText(error)}`);
      }
    },

    async preparePayment(flowId: string, body: unknown): Promise<ServiceResult> {
      const payerRaw = asRecord(body)?.payer;
      return withFlowLock(flowId, async () => {
        let flow = deps.store.get(flowId);
        if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
        const canPrepare = (record: FlowRecord) =>
          record.stage === "created" || record.stage === "prepared" || record.stage === "quote-expired" || (record.stage === "finalized" && quoteExpired(record));
        if (SUBMIT_STAGES.has(flow.stage)) {
          // Only an uncertain submit whose authorization has lapsed is looked at again; queryAndStore decides.
          if (flow.stage !== "submitted" && authorizationLapsed(flow)) await queryAndStore(flow);
          flow = deps.store.get(flowId) ?? flow;
          if (SUBMIT_STAGES.has(flow.stage)) {
            return fail(409, "already_submitted", "this payment is being submitted or was submitted; it cannot be prepared again", { flow: summary(flow) });
          }
        }
        if (!canPrepare(flow)) return fail(409, "wrong_stage", `cannot prepare a payment in stage ${flow.stage}`, { flow: summary(flow) });
        if (flow.protocol !== "eip3009") return fail(409, "protocol_not_supported", "the relay signs eip3009 only");
        if (typeof payerRaw !== "string" || !isAddress(payerRaw, { strict: false })) return fail(400, "bad_payer", "payer must be an EVM address");
        const payer = getAddress(payerRaw);
        if (sameAddress(payer, flow.payTo)) return fail(400, "payer_is_pay_to", "the payer must not be the pay-to address");
        if (!deps.chain) return fail(503, "escrow_not_configured", "set the settlement RPC and escrow address");

        let result: Record<string, unknown> | null;
        try {
          result = asRecord(await call("prepare_payment", { flow_id: flow.flowId, payer_address: payer, protocol: flow.protocol }));
        } catch (error) {
          return hspFailure(error);
        }
        const eip712 = readTypedData(result?.eip712);
        const totalRaw = rawAmountOf(result?.token_total_raw);
        const quoteExpiresAt = textOf(result?.quote_expires_at);
        const cartHashValue = textOf(result?.cart_hash);
        if (!result || !eip712 || !totalRaw || totalRaw === "0" || !quoteExpiresAt || !cartHashValue || result.payment_payload === undefined || result.payment_mandate_contents === undefined) {
          return fail(502, "prepare_incomplete", "prepare_payment did not return eip712, token_total_raw, quote_expires_at, cart_hash and the two payment objects");
        }
        if (result.pay_to !== undefined && !sameAddress(result.pay_to, flow.payTo)) return fail(502, "prepare_pay_to_mismatch", "prepare_payment pay_to is not the escrow");
        if (result.payer !== undefined && !sameAddress(result.payer, payer)) return fail(502, "prepare_payer_mismatch", "prepare_payment payer is not the requested payer");
        const returnedRequest = textOf(result.payment_request_id);
        if (returnedRequest && returnedRequest !== flow.paymentRequestId) return fail(502, "prepare_request_mismatch", "prepare_payment answered for another payment request");
        const expiresMs = Date.parse(quoteExpiresAt);
        if (!Number.isFinite(expiresMs) || expiresMs <= clock()) return fail(502, "prepare_quote_stale", "prepare_payment returned a quote that is already expired");
        if (!totalMatchesPrice(totalRaw, flow.priceUsd, flow.decimals)) {
          return fail(502, "prepare_amount_mismatch", "token_total_raw is more than 1% away from the order price in token units", {
            token_total_raw: totalRaw,
            price_usd: flow.priceUsd,
            decimals: flow.decimals,
          });
        }
        const checked = checkEip712(eip712, flow, payer, totalRaw);
        if (!checked.ok) return fail(502, "prepare_eip712_mismatch", checked.error);

        let balance: bigint | null = null;
        try {
          balance = await deps.chain.tokenBalance(flow.tokenAddress as Address, payer);
        } catch {
          balance = null;
        }
        const latest = deps.store.get(flowId);
        if (!latest || !canPrepare(latest)) return fail(409, "flow_changed", "the flow changed while preparing; read it again");
        const next: FlowRecord = {
          ...latest,
          stage: "prepared",
          finalized: null,
          submittedAt: null,
          payment: null,
          prepared: {
            payer,
            tokenTotalRaw: totalRaw,
            quoteExpiresAt,
            eip712: result.eip712,
            paymentPayload: result.payment_payload,
            paymentMandateContents: result.payment_mandate_contents,
            cartHash: cartHashValue,
            preparedAt: clock(),
          },
        };
        deps.store.put(next);
        log({ event: "payment_prepared", flow_id: flowId, quote_expires_at: quoteExpiresAt });
        return ok(200, {
          flow: summary(next),
          pay_to: flow.payTo,
          payer,
          token_total_raw: totalRaw,
          decimals: flow.decimals,
          coin: flow.coin,
          quote_expires_at: quoteExpiresAt,
          eip712: result.eip712,
          balance_raw: balance === null ? null : balance.toString(),
          balance_sufficient: balance !== null && balance >= BigInt(totalRaw),
          recipient_bound_by_signature: true,
          confirm: { pay_to: flow.payTo, payer, token_total_raw: totalRaw },
        });
      });
    },

    async finalizePayment(flowId: string, body: unknown): Promise<ServiceResult> {
      const input = asRecord(body);
      return withFlowLock(flowId, async () => {
        const flow = deps.store.get(flowId);
        if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
        if (flow.stage !== "prepared" || !flow.prepared) return fail(409, "wrong_stage", `cannot finalize in stage ${flow.stage}`, { flow: summary(flow) });
        if (quoteExpired(flow)) return markQuoteExpired(flowId);
        if (!confirmedMatches(readConfirmed(input?.confirmed), flow)) {
          return fail(409, "confirmation_mismatch", "confirmed pay_to, payer and token_total_raw must equal the prepared values");
        }
        const signature = input?.signature;
        if (typeof signature !== "string" || !isHex(signature, { strict: true }) || size(signature as Hex) !== 65) {
          return fail(400, "bad_signature", "signature must be a 65-byte 0x hex value");
        }
        const eip712 = readTypedData(flow.prepared.eip712);
        if (!eip712) return fail(500, "stored_eip712_unreadable", "the stored signing data cannot be read");
        let signer: Address;
        try {
          signer = await recoverTypedDataAddress({ ...viemTypedData(eip712), signature: signature as Hex });
        } catch {
          return fail(400, "signature_check_failed", "the signature could not be checked against the signing data");
        }
        if (!sameAddress(signer, flow.prepared.payer)) return fail(400, "signature_not_from_payer", "the signature is not from the confirmed payer");
        if (!deps.chain) return fail(503, "escrow_not_configured", "set the settlement RPC and escrow address");
        let balance: bigint;
        try {
          balance = await deps.chain.tokenBalance(flow.tokenAddress as Address, flow.prepared.payer as Address);
        } catch {
          return fail(503, "balance_unknown", "could not read the payer balance; not finalizing");
        }
        if (balance < BigInt(flow.prepared.tokenTotalRaw)) {
          return fail(409, "insufficient_balance", "the payer balance is below token_total_raw; fund the wallet first", {
            balance_raw: balance.toString(),
            token_total_raw: flow.prepared.tokenTotalRaw,
          });
        }
        let result: Record<string, unknown> | null;
        try {
          result = asRecord(
            await call("finalize_payment", {
              signature,
              payment_payload: flow.prepared.paymentPayload,
              payment_mandate_contents: flow.prepared.paymentMandateContents,
              cart_hash: flow.prepared.cartHash,
            }),
          );
        } catch (error) {
          if (error instanceof HspToolError && error.gatewayCode === HSP_QUOTE_EXPIRED_CODE) return markQuoteExpired(flowId);
          return hspFailure(error);
        }
        const mandate = result?.payment_mandate_json;
        if (mandate === undefined || mandate === null || mandate === "") return fail(502, "finalize_incomplete", "finalize_payment gave no payment_mandate_json");
        const latest = deps.store.get(flowId);
        if (!latest || latest.stage !== "prepared" || latest.prepared?.cartHash !== flow.prepared.cartHash) {
          return fail(409, "flow_changed", "the flow changed while finalizing; read it again");
        }
        const next: FlowRecord = { ...latest, stage: "finalized", finalized: { paymentMandateJson: mandate, finalizedAt: clock() } };
        deps.store.put(next);
        log({ event: "payment_finalized", flow_id: flowId });
        const confirm = { pay_to: flow.payTo, payer: flow.prepared.payer, token_total_raw: flow.prepared.tokenTotalRaw };
        return ok(200, { flow: summary(next), ...confirm, confirm });
      });
    },

    async submitPayment(flowId: string, body: unknown): Promise<ServiceResult> {
      const confirmed = readConfirmed(asRecord(body)?.confirmed);
      return withFlowLock(flowId, async () => {
        const flow = deps.store.get(flowId);
        if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
        if (SUBMIT_STAGES.has(flow.stage)) return fail(409, "already_submitted", "this payment was already submitted; query it instead of submitting again", { flow: summary(flow) });
        if (flow.stage !== "finalized" || !flow.finalized) return fail(409, "wrong_stage", `cannot submit in stage ${flow.stage}`, { flow: summary(flow) });
        if (!confirmedMatches(confirmed, flow)) return fail(409, "confirmation_mismatch", "confirmed pay_to, payer and token_total_raw must equal the prepared values");
        if (quoteExpired(flow)) return markQuoteExpired(flowId);
        // Written to disk before HSP is called. From here on no prepare or submit is taken.
        const startedAt = clock();
        update(flowId, (latest) => ({ ...latest, stage: "submitting", submittedAt: startedAt, payment: null }));
        let answer: unknown;
        try {
          answer = await call("submit_payment", { payment_mandate_json: flow.finalized.paymentMandateJson });
        } catch (error) {
          // An expired quote needs a new prepare. Only a certain refusal before execution goes back to finalized.
          // Only HSP's code field counts here: a 30043 that merely appears in error text could hide a received submit.
          if (error instanceof HspToolError && error.codeInField && error.gatewayCode === HSP_QUOTE_EXPIRED_CODE) return markQuoteExpired(flowId);
          if (refusedBeforeExecution(error)) {
            update(flowId, (latest) => ({ ...latest, stage: "finalized", submittedAt: null }));
            return hspFailure(error);
          }
          // HSP may have received it. Kept as attempted, never sent again; the same payment is queried.
          const uncertain = update(flowId, (latest) => ({ ...latest, stage: "submit-uncertain" }));
          log({ event: "submit_uncertain", flow_id: flowId, error: error instanceof Error ? error.name : "unknown" });
          return ok(202, {
            flow: summary(uncertain),
            note: "submission is uncertain; the relay queries the same payment instead of submitting again",
            ...(error instanceof HspToolError || error instanceof HspRpcError ? { hsp_message: untrustedText(error.message) } : {}),
          });
        }
        // The submit answer's status and attribution are not trusted; only query_payment decides the register.
        const next = update(flowId, (latest) => ({
          ...latest,
          stage: "submitted",
          payment: { status: null, phase: "poll", attributionVerified: null, txHash: null, payer: null, payTo: null, tokenAddress: null, statusReason: null, lastQueryAt: 0 },
        }));
        log({ event: "payment_submitted", flow_id: flowId, answer_status: readQueriedPayment(answer).status });
        return ok(202, { flow: summary(next) });
      });
    },

    async getFlow(flowId: string, { refresh: doRefresh = false } = {}): Promise<ServiceResult> {
      const flow = deps.store.get(flowId);
      if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
      if (doRefresh) return refresh(flowId, { background: true });
      return ok(200, { flow: summary(flow) });
    },

    registration(flowId: string): ServiceResult {
      const flow = deps.store.get(flowId);
      if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
      const s = summary(flow);
      return ok(200, { flow_id: flow.flowId, payment_request_id: flow.paymentRequestId, order_id: flow.orderId, escrow: flow.payTo, register: s.register, payment: s.payment });
    },

    /** A person tries the register again. It only ever sends the same pinned arguments, so it cannot register twice. */
    async registerNow(flowId: string): Promise<ServiceResult> {
      const flow = deps.store.get(flowId);
      if (!flow) return fail(404, "flow_not_found", "no such flow on this relay");
      if (!flow.payment || !paymentAllowsRegister(flow.payment)) {
        return fail(409, "payment_not_safe", "the register waits for payment-safe or later with attribution_verified true", { flow: summary(flow) });
      }
      const next = await maybeRegister(flow, { manual: true });
      return ok(200, { flow: summary(next) });
    },

    /** Queries submitted payments when due and registers confirmed ones. After a restart it carries on from the ledger. */
    async pollDue(): Promise<void> {
      if (polling) return;
      polling = true;
      try {
        const now = clock();
        // Hourly: drop flows that were never submitted and are over a day old. Submitted ones and register keys stay.
        if (now - lastPrune >= PRUNE_EVERY_MS) {
          lastPrune = now;
          const stale = deps.store.list().filter((f) => UNSUBMITTED_STAGES.has(f.stage) && f.register === null && now - f.createdAt > UNSUBMITTED_KEEP_MS);
          const dropped = stale.length > 0 ? deps.store.remove(stale.map((f) => f.flowId)) : 0;
          if (dropped > 0) log({ event: "ledger_pruned", dropped });
        }
        const due = deps.store
          .list()
          .filter((flow) => {
            if (!wantsQuery(flow)) return false;
            const interval = autoQueryIntervalMs(flow.submittedAt, now);
            if (interval === null) return false;
            return !flow.payment || now - flow.payment.lastQueryAt >= interval;
          })
          .sort((a, b) => (a.payment?.lastQueryAt ?? 0) - (b.payment?.lastQueryAt ?? 0))
          .slice(0, POLL_BATCH);
        for (const flow of due) {
          await refresh(flow.flowId);
          const after = deps.store.get(flow.flowId) ?? flow;
          if (!pendingLogged.has(flow.flowId) && isPendingConfirmation(after.submittedAt, clock(), after.payment?.phase ?? null)) {
            pendingLogged.add(flow.flowId);
            log({ event: "pending_confirmation", flow_id: flow.flowId, payment_request_id: flow.paymentRequestId });
          }
        }
        // Registers left half done by a restart (pinned, or sent and not yet confirmed) carry on.
        for (const flow of deps.store.list()) {
          const state = flow.register?.state ?? null;
          if (flow.payment && paymentAllowsRegister(flow.payment) && (state === null || state === "pending" || state === "sent")) await maybeRegister(flow);
        }
      } finally {
        polling = false;
      }
    },
  };
}

export type RelayService = ReturnType<typeof createRelayService>;
