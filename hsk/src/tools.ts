/*
  The six chat tools and the payment card's actions (hsk/README.md, "Tool API").

  `createHskTools(config)` returns `run(name, args)`, which never throws and
  always answers `{ ok: true, card, ... }` or `{ ok: false, error, message }`.
  State (commitments, comparisons, verdicts, simulated payments) lives in this
  process's memory for an hour.
*/

import { randomBytes, timingSafeEqual } from "node:crypto";
import { encodeFunctionData, getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress, size, type Address, type Hex } from "viem";
import { buyerCheck, type BuyerCheck, type BuyerFailure } from "./buyer.ts";
import { isCommitmentId, isScene, readCommitment, type Commitment, type Scene } from "./commitment.ts";
import {
  BASE_CHAIN_ID,
  BASE_USDC,
  BASE_WETH,
  chainName,
  HSK_CHAIN_ID,
  MAX_SELL_RAW,
  MIN_SELL_RAW,
  PARTIAL_SHARE_K,
  ROUTE_FEE_DECIMALS,
  ROUTE_FEE_USD,
} from "./constants.ts";
import { readDeployment, recordTx, settleTx, type Deployment, type TxRequest } from "./escrow.ts";
import { isFlowId, paymentReady, type HspClient, type HspError, type HspFlow } from "./hsp.ts";
import { promiseTypedDataJson, type RouterPromise } from "./promise.ts";
import { rpcCall, type RpcOptions } from "./rpc.ts";
import { sellerCommit, type MarketDeps, type SellerFailure } from "./seller.ts";
import { buildSwapCard } from "./swap.ts";
import type { quoteOneVendor } from "./vendors.ts";
import { amountView, parseAmount, untrusted, type AmountView } from "./units.ts";
import { verdictDraft, verdictTypedData, verdictTypedDataJson, verdictDigest, type VerdictDraft, type VerdictMessageJson } from "./verdict.ts";

export type ToolAnswer = { readonly ok: true; readonly card: Record<string, unknown>; readonly [key: string]: unknown } | { readonly ok: false; readonly error: string; readonly message: string; readonly [key: string]: unknown };

export type HskToolsConfig = {
  readonly baseRpc: RpcOptions;
  readonly hsp: HspClient;
  /** Where HSP pays and `settle` runs. In simulated mode the escrow may be null. */
  readonly settlement: { readonly chainId: number; readonly rpc: RpcOptions | null; readonly escrow: Address | null };
  /** HashKey Chain escrow used for `record`. */
  readonly record177: { readonly rpc: RpcOptions; readonly escrow: Address | null };
  readonly ttlSeconds: number;
  /** How many commitments this process keeps (default 500). */
  readonly maxEntries?: number;
  /** Tests replace the network parts of the market (quotes, simulations, the swap card's own quote). */
  readonly market?: Omit<MarketDeps, "rpc"> & { readonly quoteOne?: typeof quoteOneVendor };
  /** Unix milliseconds. */
  readonly now?: () => number;
};

const ERC1271_ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
] as const;

const STATE_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 500;
const DEPLOYMENT_TTL_MS = 5 * 60_000;

/** A verdict and the comparison it was made from; both are fixed once made. */
type VerdictState = { readonly draft: VerdictDraft; readonly message: VerdictMessageJson; readonly digest: Hex; readonly check: BuyerCheck };

type Entry = {
  commitment: Commitment;
  promise: RouterPromise;
  /**
    "created": this process's seller made it. "handed_back": a caller returned it and it passed
    readCommitment. A handed-back commitment is checked but not proven to be the seller's own, so
    it is never sent to the relay for the router's signature (live hsp_pay refuses it).
  */
  origin: "created" | "handed_back";
  savedAt: number;
  check: BuyerCheck | null;
  flowId: string | null;
  /** Set while hsp_pay is opening the order, so two calls at once do not open two. */
  opening: Promise<ToolAnswer> | null;
  /** Set while a comparison runs, so calls at once share one. */
  checking: Promise<BuyerCheck | ToolAnswer> | null;
  /** Set while the verdict is being made, so calls at once get the same one. */
  judging: Promise<ToolAnswer | null> | null;
  verdict: VerdictState | null;
};

const MESSAGES: Record<string, string> = {
  invalid_arguments: "The tool arguments are not in the expected form.",
  unknown_tool: "There is no such tool.",
  unsupported_pair: "This demo sells one pair only: USDC to WETH on Base (chain 8453).",
  amount_out_of_range: "The amount must be between 1 and 100 USDC.",
  no_vendor_quotes: "No swap vendor answered with a route. Try again in a minute.",
  block_unavailable: "The node no longer has the promised block. Ask the seller for a new commitment.",
  not_enough_candidates: "Fewer than three routes could be measured at that block, so there is no comparison.",
  simulation_unavailable: "The Base node could not simulate the routes right now.",
  insufficient_balance: "The simulation address no longer holds enough USDC at that block.",
  unknown_commitment: "This server does not have that commitment. Pass the commitment object from seller_commitment, or ask for a new one.",
  commitment_invalid: "The commitment does not check out (route hash, promise hash, pair or seller differ).",
  commitment_expired: "The promise has expired. Ask the seller for a new commitment.",
  payment_missing: "Pay the route fee first (hsp_pay): the verdict names the escrow order of that payment.",
  payment_not_confirmed: "The HSP payment is not confirmed and registered with the escrow yet.",
  no_best_route: "No route received anything at that block, so there is no TCA record to sign.",
  verdict_missing: "Ask for the verdict first (verdict); its signature is what settles.",
  bad_signature: "The verdict signature is not from the buyer who paid.",
  account_invalid: "The account must be an EVM address.",
  no_route: "There is no route to swap through for this verdict.",
  vendor_unavailable: "The swap vendor did not answer for your address. Try again.",
  unknown_flow: "This server does not have that payment for that commitment.",
  payer_mismatch: "This payment is already being paid from another wallet.",
  server_busy: "This server is holding too many open payments right now. Try again later.",
  commitment_not_ours: "This server did not make that commitment, so it will not ask the router to sign it. Ask the seller for a new commitment.",
};

function refuse(error: string, extra: Record<string, unknown> = {}): ToolAnswer {
  return { ok: false, error, message: MESSAGES[error] ?? "The request was refused.", ...extra };
}

function hspRefuse(e: HspError): ToolAnswer {
  return { ok: false, error: e.error, message: e.message, ...(e.hspMessage ? { hspMessage: e.hspMessage } : {}) };
}

function args(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : value === undefined || value === null ? {} : null;
}

function tokenOf(value: unknown): "USDC" | "WETH" | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const upper = v.toUpperCase();
  if (upper === "USDC" || (isAddress(v, { strict: false }) && isAddressEqual(getAddress(v), BASE_USDC.address))) return "USDC";
  if (upper === "WETH" || upper === "ETH" || (isAddress(v, { strict: false }) && isAddressEqual(getAddress(v), BASE_WETH.address))) return "WETH";
  return null;
}

/** Tool definitions in the OpenAI function format (DeepInfra's `tools`). */
export const HSK_TOOLS = [
  {
    type: "function",
    function: {
      name: "seller_commitment",
      description:
        "Ask the seller router for a signed best-execution promise to swap USDC to WETH on Base: block N, promised output, tolerance, fee and expiry. Returns a commitment card and a commitmentId for the next tools.",
      parameters: {
        type: "object",
        properties: {
          sellToken: { type: "string", description: "Token to sell: USDC (symbol or Base address)." },
          buyToken: { type: "string", description: "Token to buy: WETH (ETH means WETH here)." },
          amount: { type: "string", description: "Amount to sell in token units, e.g. \"5\". 1 to 100." },
          chainId: { type: "integer", description: "8453 (Base)." },
          scene: {
            type: "string",
            enum: ["good", "partial", "bad"],
            description: "Demo seller behaviour. good: sells its best route. partial: a slightly worse route with a wider tolerance. bad: its worst route, claimed as best. Default good.",
          },
        },
        required: ["sellToken", "buyToken", "amount", "chainId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "hsp_pay",
      description: "Open the HSP (HashKey Merchant) payment of the route fee for a commitment. Returns a payment card; the person signs the payment in their wallet from that card.",
      parameters: {
        type: "object",
        properties: { commitmentId: { type: "string" }, commitment: { type: "object", description: "Only if a tool answered unknown_commitment: the commitment object from seller_commitment's answer." } },
        required: ["commitmentId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verify_best_execution",
      description:
        "As the buyer, fetch fresh quotes from public swap APIs and simulate them with the sold route at the promised block N. Returns the same-block comparison table.",
      parameters: {
        type: "object",
        properties: { commitmentId: { type: "string" }, commitment: { type: "object", description: "Only if a tool answered unknown_commitment: the commitment object from seller_commitment's answer." } },
        required: ["commitmentId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verdict",
      description: "Turn the comparison into a verdict (buy, partial or refund) and the EIP-712 message the buyer signs. Needs the HSP payment to be confirmed.",
      parameters: {
        type: "object",
        properties: { commitmentId: { type: "string" }, commitment: { type: "object", description: "Only if a tool answered unknown_commitment: the commitment object from seller_commitment's answer." } },
        required: ["commitmentId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "settle_and_record",
      description:
        "Given the buyer's verdict signature, build the escrow settle transaction (settlement network) and the HashKey Chain record transaction for the person's wallet.",
      parameters: {
        type: "object",
        properties: {
          commitmentId: { type: "string" },
          verdictSig: { type: "string", description: "65-byte hex signature of the verdict typed data." },
          settlementTx: { type: "string", description: "Hash of the mined settle transaction, once known." },
          commitment: { type: "object", description: "Only if a tool answered unknown_commitment: the commitment object from seller_commitment's answer." },
        },
        required: ["commitmentId", "verdictSig"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "swap_card",
      description:
        "Build the Base swap card for the person's wallet: after a buy the route bought, after a partial or refund the best route found. The person signs it in their wallet.",
      parameters: {
        type: "object",
        properties: {
          commitmentId: { type: "string" },
          account: { type: "string", description: "The person's wallet address." },
          commitment: { type: "object", description: "Only if a tool answered unknown_commitment: the commitment object from seller_commitment's answer." },
        },
        required: ["commitmentId", "account"],
        additionalProperties: false,
      },
    },
  },
] as const;

export const CHAT_TOOL_NAMES = HSK_TOOLS.map((t) => t.function.name);
export const CARD_ACTION_NAMES = ["hsp_prepare", "hsp_finalize", "hsp_submit", "hsp_status"] as const;

function flowView(flow: HspFlow) {
  return {
    flowId: flow.flowId,
    orderId: flow.orderId,
    stage: flow.stage,
    payTo: flow.payTo,
    settlement: { chainId: flow.chainId, name: chainName(flow.chainId), network: flow.network, token: flow.token, decimals: flow.decimals },
    payer: flow.payer,
    amount: flow.amountRaw ? amountView(BigInt(flow.amountRaw), { symbol: "USDC", decimals: flow.decimals }) : null,
    payment: flow.payment,
    registered: flow.registered,
    pendingLabel: flow.pendingLabel,
    pollingStopped: flow.pollingStopped,
  };
}

function paySteps(flow: HspFlow) {
  const stage = flow.stage;
  const after = (stages: readonly string[]) => stages.includes(stage);
  const prepared = after(["prepared", "finalized", "submitting", "submitted", "submit-uncertain"]);
  const finalized = after(["finalized", "submitting", "submitted", "submit-uncertain"]);
  const submitted = after(["submitting", "submitted", "submit-uncertain"]);
  return [
    { id: "order", state: "done" },
    { id: "prepare", state: prepared ? "done" : "todo", needs: "payer" },
    { id: "sign", state: finalized ? "done" : "todo", human: true, what: "EIP-3009 payment authorization from your wallet" },
    { id: "finalize", state: finalized ? "done" : "todo" },
    { id: "submit", state: submitted ? "done" : "todo", human: true, what: "confirm the amount and recipient again" },
    { id: "confirm", state: paymentReady(flow) ? "done" : submitted ? "running" : "todo" },
  ];
}

export function createHskTools(config: HskToolsConfig) {
  const now = config.now ?? Date.now;
  const MAX_ENTRIES = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const market: MarketDeps & { readonly quoteOne?: typeof quoteOneVendor } = { rpc: config.baseRpc, now, ...config.market };
  const entries = new Map<string, Entry>();
  /**
    Payments this process opened: which commitment they pay for, the payer fixed by the first prepare, and the
    pay token. The pay token is handed out once, by the hsp_pay call that opened the payment, and every card action
    must present it: knowing a commitment id (it may show in a chat transcript) is not enough to act on its payment.
  */
  const flows = new Map<string, { commitmentId: string; payer: Address | null; token: string }>();
  let deployments: { at: number; settlement: Deployment; record177: Deployment } | null = null;

  async function deploymentStatus() {
    if (deployments && now() - deployments.at < DEPLOYMENT_TTL_MS) return deployments;
    const [settlement, record177] = await Promise.all([
      config.settlement.rpc ? readDeployment(config.settlement.rpc, config.settlement.escrow, config.settlement.chainId) : Promise.resolve<Deployment>({ status: "not_deployed", reason: "no settlement RPC" }),
      readDeployment(config.record177.rpc, config.record177.escrow, HSK_CHAIN_ID),
    ]);
    deployments = { at: now(), settlement, record177 };
    return deployments;
  }

  async function modeAndBadges() {
    const d = await deploymentStatus();
    const badges: string[] = [];
    if (config.hsp.mode === "simulated") badges.push("HSP QA not allowed yet · simulated");
    if (d.settlement.status !== "deployed") badges.push("Settlement escrow not deployed");
    if (d.record177.status !== "deployed") badges.push("HashKey Chain record contract not deployed");
    return { mode: { hsp: config.hsp.mode, contracts: { settlement: d.settlement.status, record177: d.record177.status } }, badges };
  }

  /**
    Makes room for one more entry. Drops entries past their hour, then the least recently used entries that hold no
    payment and no verdict. An entry with a payment or a verdict stays for its hour whatever others do; if only such
    entries are left there is no room (false), and the new entry is refused rather than pushing one out.
  */
  function makeRoom(): boolean {
    const cutoff = now() - STATE_TTL_MS;
    for (const [id, entry] of entries) if (entry.savedAt < cutoff) entries.delete(id);
    if (entries.size >= MAX_ENTRIES) {
      const evictable = [...entries.entries()].filter(([, e]) => !e.flowId && !e.verdict && !e.opening).sort((a, b) => a[1].savedAt - b[1].savedAt);
      for (const [id] of evictable) {
        if (entries.size < MAX_ENTRIES) break;
        entries.delete(id);
      }
    }
    for (const [flowId, owner] of flows) if (!entries.has(owner.commitmentId)) flows.delete(flowId);
    return entries.size < MAX_ENTRIES;
  }

  /**
    The entry for `commitmentId`. A commitment handed back by the caller is checked (readCommitment, and not
    expired) and kept only when `handBack` is "keep"; with "refuse" the tool will not act on one at all, and
    nothing is saved.
  */
  async function entryFor(a: Record<string, unknown>, handBack: "keep" | "refuse" = "keep"): Promise<Entry | ToolAnswer> {
    const id = a.commitmentId;
    if (!isCommitmentId(id)) return refuse("invalid_arguments");
    const found = entries.get(id);
    if (found && now() - found.savedAt < STATE_TTL_MS) {
      found.savedAt = now();
      return found;
    }
    if (a.commitment === undefined || a.commitment === null) return refuse("unknown_commitment");
    if (handBack === "refuse") return refuse("commitment_not_ours");
    const router = await config.hsp.routerAddress();
    if (!router.ok) return hspRefuse(router);
    const nowSec = Math.floor(now() / 1000);
    const read = readCommitment(a.commitment, { routerAddress: router.value, nowSec });
    if (!read || read.commitment.id !== id) return refuse("commitment_invalid");
    if (nowSec > Number(read.promise.expiresAt)) return refuse("commitment_expired");
    if (!makeRoom()) return refuse("server_busy");
    const entry: Entry = { commitment: read.commitment, promise: read.promise, origin: "handed_back", savedAt: now(), check: null, flowId: null, opening: null, checking: null, judging: null, verdict: null };
    entries.set(id, entry);
    return entry;
  }

  function isAnswer(value: Entry | ToolAnswer): value is ToolAnswer {
    return "ok" in value;
  }

  function comparisonCard(check: BuyerCheck) {
    return {
      kind: "same_block_comparison",
      commitmentId: check.commitmentId,
      chain: { id: BASE_CHAIN_ID, name: "Base" },
      blockNumber: check.blockNumber,
      basis: "WETH received at block N, eth_simulateV1, approve + swap per route",
      toleranceBps: check.toleranceBps,
      rows: check.rows.map((row) => ({
        label: row.label,
        sold: row.sold,
        vendor: row.vendor,
        name: row.name,
        out: row.out === null ? null : amountView(BigInt(row.out), BASE_WETH),
        diffBps: row.diffBps,
        verdict: row.verdict,
        routeHash: row.routeHash,
        gasUsed: row.gasUsed,
        revert: row.revert === null ? null : untrusted(row.revert),
      })),
      best: check.best ? { label: check.best.label, vendor: check.best.vendor, name: check.best.name, routeHash: check.best.routeHash, out: amountView(BigInt(check.best.out), BASE_WETH) } : null,
      sold: check.sold,
      tca: check.tca ? { message: check.tca, structHash: check.tcaHash } : null,
      vendorFailures: check.vendorFailures.map((f) => ({ vendor: f.vendor, reason: untrusted(f.reason) })),
      checkedAt: check.checkedAt,
    };
  }

  /**
    The buyer's comparison for this entry. After a verdict, always the verdict's own comparison. Before it, a fresh
    one, shared by calls that arrive while it runs; a comparison that finishes after a verdict was made never
    replaces the verdict's.
  */
  async function runCheck(entry: Entry): Promise<BuyerCheck | ToolAnswer> {
    if (entry.verdict) return entry.verdict.check;
    if (entry.checking) return entry.checking;
    const run = (async (): Promise<BuyerCheck | ToolAnswer> => {
      const result = await buyerCheck(entry.commitment, market);
      if (!result.ok) return refuse(result.error satisfies BuyerFailure);
      if (entry.verdict) return entry.verdict.check;
      entry.check = result.check;
      entry.savedAt = now();
      return result.check;
    })();
    entry.checking = run;
    try {
      return await run;
    } finally {
      if (entry.checking === run) entry.checking = null;
    }
  }

  /**
    ERC-1271: asks the buyer's contract on the settlement chain (or HashKey Chain when there is no settlement RPC)
    whether `signature` is valid for `digest`. False on any failure.
  */
  async function erc1271Valid(account: Address, digest: Hex, signature: Hex): Promise<boolean> {
    const rpc = config.settlement.rpc ?? config.record177.rpc;
    try {
      const data = encodeFunctionData({ abi: ERC1271_ABI, functionName: "isValidSignature", args: [digest, signature] });
      const result = await rpcCall<string>(rpc, "eth_call", [{ to: account, data }, "latest"]);
      return typeof result === "string" && result.toLowerCase().startsWith("0x1626ba7e");
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ tools

  async function sellerCommitment(a: Record<string, unknown>): Promise<ToolAnswer> {
    const chainId = typeof a.chainId === "string" && /^\d+$/u.test(a.chainId) ? Number(a.chainId) : a.chainId;
    if (chainId !== BASE_CHAIN_ID || tokenOf(a.sellToken) !== "USDC" || tokenOf(a.buyToken) !== "WETH") return refuse("unsupported_pair");
    const amount = parseAmount(a.amount, BASE_USDC.decimals);
    if (amount === null) return refuse("invalid_arguments");
    if (amount < MIN_SELL_RAW || amount > MAX_SELL_RAW) return refuse("amount_out_of_range");
    let scene: Scene = "good";
    if (a.scene !== undefined && a.scene !== null) {
      if (!isScene(a.scene)) return refuse("invalid_arguments");
      scene = a.scene;
    }
    const router = await config.hsp.routerAddress();
    if (!router.ok) return hspRefuse(router);
    const sold = await sellerCommit({ sellAmount: amount, scene, routerAddress: router.value, ttlSeconds: config.ttlSeconds }, market);
    if (!sold.ok) {
      return refuse(sold.error satisfies SellerFailure, sold.vendorFailures ? { vendorFailures: sold.vendorFailures.map((f) => ({ vendor: f.vendor, reason: untrusted(f.reason) })) } : {});
    }
    if (!makeRoom()) return refuse("server_busy");
    const { commitment, promise } = sold;
    entries.set(commitment.id, { commitment, promise, origin: "created", savedAt: now(), check: null, flowId: null, opening: null, checking: null, judging: null, verdict: null });
    const { mode, badges } = await modeAndBadges();
    return {
      ok: true,
      commitmentId: commitment.id,
      commitment,
      card: {
        kind: "seller_commitment",
        commitmentId: commitment.id,
        scene: commitment.scene,
        scenePlayed: commitment.scenePlayed,
        chain: { id: BASE_CHAIN_ID, name: "Base" },
        sell: { ...amountView(promise.sellAmount, BASE_USDC), address: BASE_USDC.address },
        buy: { token: BASE_WETH.symbol, address: BASE_WETH.address, decimals: BASE_WETH.decimals },
        blockNumber: promise.blockNumber.toString(),
        promisedOut: amountView(promise.promisedOut, BASE_WETH),
        toleranceBps: promise.toleranceBps,
        fee: { ...amountView(BigInt(commitment.feeRaw), { symbol: "USDC", decimals: ROUTE_FEE_DECIMALS }), paidVia: "HSP" },
        expiresAt: Number(promise.expiresAt),
        route: { vendor: commitment.sold.vendor, name: commitment.sold.name, to: commitment.sold.to, routeHash: commitment.sold.routeHash },
        sellerRanking: commitment.sellerRanking.map((row) => ({
          vendor: row.vendor,
          name: row.name,
          out: row.out === null ? null : amountView(BigInt(row.out), BASE_WETH),
          diffBps: row.diffBps,
          verdict: row.verdict,
        })),
        promise: promiseTypedDataJson(promise),
        promiseHash: commitment.promiseHash,
        router: { address: router.value, signature: null, status: config.hsp.mode === "live" ? "pending_order" : "simulated" },
        vendorFailures: sold.vendorFailures.map((f) => ({ vendor: f.vendor, reason: untrusted(f.reason) })),
        mode,
        badges,
      },
    };
  }

  /**
    What every payment card action carries, so a simulated payment never shows as a real one: `simulated`, and the
    same `mode` and `badges` as the tool cards ("payment-safe" and "registered" mean nothing when simulated is true).
  */
  async function actionMarks() {
    const { mode, badges } = await modeAndBadges();
    return { simulated: config.hsp.mode === "simulated", mode, badges };
  }

  async function payCard(entry: Entry, flow: HspFlow, payToken: string | null): Promise<ToolAnswer> {
    const { mode, badges } = await modeAndBadges();
    return {
      ok: true,
      card: {
        kind: "hsp_payment",
        commitmentId: entry.commitment.id,
        ...flowView(flow),
        // Only in the answer that opened the payment. The card keeps it; the chat model does not need it.
        payToken,
        price: { usd: ROUTE_FEE_USD },
        router: {
          address: flow.routerAddress,
          signature: flow.promiseSignature,
          status: config.hsp.mode === "live" ? "verified" : "simulated",
        },
        steps: paySteps(flow),
        actions: { prepare: "hsp_prepare", finalize: "hsp_finalize", submit: "hsp_submit", status: "hsp_status" },
        simulated: config.hsp.mode === "simulated",
        mode,
        badges,
      },
    };
  }

  /**
    One payment per commitment. Once an order is open, hsp_pay only reports it (without the pay token): a failed
    status read is returned as the error, never answered by opening a second order the buyer might pay instead.
  */
  async function hspPay(a: Record<string, unknown>): Promise<ToolAnswer> {
    // Live: only a commitment this server's seller made is sent for the router's signature.
    const entry = await entryFor(a, config.hsp.mode === "live" ? "refuse" : "keep");
    if (isAnswer(entry)) return entry;
    if (entry.opening) {
      await entry.opening.catch(() => undefined);
    }
    if (entry.flowId) {
      const existing = await config.hsp.status(entry.flowId, false);
      return existing.ok ? payCard(entry, existing.value, null) : hspRefuse(existing);
    }
    if (Math.floor(now() / 1000) > Number(entry.promise.expiresAt)) return refuse("commitment_expired");
    if (config.hsp.mode === "live" && entry.origin !== "created") return refuse("commitment_not_ours");
    const open = (async (): Promise<ToolAnswer> => {
      const opened = await config.hsp.createOrder({ promise: entry.promise, priceUsd: ROUTE_FEE_USD });
      if (!opened.ok) return hspRefuse(opened);
      entry.flowId = opened.value.flowId;
      entry.savedAt = now();
      const payToken = randomBytes(16).toString("hex");
      flows.set(opened.value.flowId, { commitmentId: entry.commitment.id, payer: null, token: payToken });
      return payCard(entry, opened.value, payToken);
    })();
    entry.opening = open;
    try {
      return await open;
    } finally {
      entry.opening = null;
    }
  }

  async function verifyBestExecution(a: Record<string, unknown>): Promise<ToolAnswer> {
    const entry = await entryFor(a);
    if (isAnswer(entry)) return entry;
    // Once a verdict is out, its comparison is fixed (runCheck returns it): the buyer may be signing it right now.
    const check = await runCheck(entry);
    if ("ok" in check) return check;
    const { mode, badges } = await modeAndBadges();
    return { ok: true, card: { ...comparisonCard(check), fixedByVerdict: entry.verdict !== null, mode, badges } };
  }

  function reasonFor(draft: VerdictDraft, check: BuyerCheck): string {
    const block = check.blockNumber;
    if (draft.kind === "buy") {
      return check.sold.noiseBand
        ? `The sold route was ${Math.abs(check.sold.diffBps ?? 0)} bps short of the best at block ${block}, within the 2 bps noise band: counted as best.`
        : `The sold route gave the best output at block ${block}.`;
    }
    if (draft.kind === "partial") {
      return `The sold route was ${Math.abs(check.sold.diffBps ?? 0)} bps short of the best at block ${block}, within the promised ${check.toleranceBps} bps: the seller keeps ${draft.sellerShareBps / 100}% of the fee (10000 + diffBps x ${PARTIAL_SHARE_K}).`;
    }
    if (check.sold.verdict === "reverted") return `The sold route reverted at block ${block}: full refund.`;
    return `The sold route was ${Math.abs(check.sold.diffBps ?? 0)} bps short of the best at block ${block}, beyond the promised ${check.toleranceBps} bps: full refund.`;
  }

  async function verdict(a: Record<string, unknown>): Promise<ToolAnswer> {
    const entry = await entryFor(a);
    if (isAnswer(entry)) return entry;
    if (!entry.flowId) return refuse("payment_missing");
    const status = await config.hsp.status(entry.flowId, false);
    if (!status.ok) return hspRefuse(status);
    const flow = status.value;
    if (!paymentReady(flow) || !flow.payer) return refuse("payment_not_confirmed", { stage: flow.stage });
    const payer = flow.payer;
    // A verdict is made once per commitment, by one call; calls that arrive meanwhile wait for it. Afterwards it is
    // only repeated, so a signature over it stays valid.
    if (!entry.verdict) {
      entry.judging ??= (async (): Promise<ToolAnswer | null> => {
        const ran = entry.check ?? (await runCheck(entry));
        if ("ok" in ran) return ran;
        if (entry.verdict) return null;
        if (!ran.tca) return refuse("no_best_route");
        const paid = flow.amountRaw ? BigInt(flow.amountRaw) : BigInt(entry.commitment.feeRaw);
        const draft = verdictDraft({ verdict: ran.sold.verdict, diffBps: ran.sold.diffBps }, paid);
        const message: VerdictMessageJson = {
          orderId: flow.orderId,
          buyer: payer,
          promiseHash: entry.commitment.promiseHash,
          settlementChainId: String(flow.chainId),
          escrow: flow.payTo,
          kind: draft.kindCode,
          sellerShareBps: draft.sellerShareBps,
          tca: ran.tca,
        };
        entry.verdict = { draft, message, digest: verdictDigest(message), check: ran };
        entry.check = ran;
        entry.savedAt = now();
        return null;
      })();
      const judging = entry.judging;
      let refused: ToolAnswer | null;
      try {
        refused = await judging;
      } finally {
        if (entry.judging === judging) entry.judging = null;
      }
      if (refused) return refused;
    }
    if (!entry.verdict) return refuse("verdict_missing");
    const { draft, message, digest, check } = entry.verdict;
    const { mode, badges } = await modeAndBadges();
    const token = { symbol: "USDC", decimals: flow.decimals };
    return {
      ok: true,
      card: {
        kind: "verdict",
        commitmentId: entry.commitment.id,
        verdict: draft.kind,
        sellerShareBps: draft.sellerShareBps,
        clamped: draft.clamped,
        seller: amountView(draft.sellerAmount, token),
        buyer: amountView(draft.buyerAmount, token),
        reason: reasonFor(draft, check),
        comparison: comparisonCard(check),
        signer: message.buyer,
        typedData: verdictTypedDataJson(message),
        digest,
        mode,
        badges,
      },
    };
  }

  async function settleAndRecord(a: Record<string, unknown>): Promise<ToolAnswer> {
    const entry = await entryFor(a);
    if (isAnswer(entry)) return entry;
    if (!entry.verdict) return refuse("verdict_missing");
    const sig = a.verdictSig;
    // 65 bytes for an account; contract wallets (ERC-1271) may return longer signatures.
    if (typeof sig !== "string" || !isHex(sig, { strict: true }) || size(sig) < 65 || size(sig) > 4096) return refuse("bad_signature");
    const { message, digest } = entry.verdict;
    let signedBy: "account" | "contract" | null = null;
    if (size(sig) === 65) {
      try {
        const recovered = await recoverTypedDataAddress({ ...verdictTypedData(message), signature: sig });
        if (isAddressEqual(recovered, message.buyer)) signedBy = "account";
      } catch {
        signedBy = null;
      }
    }
    if (!signedBy && (await erc1271Valid(message.buyer, digest, sig))) signedBy = "contract";
    if (!signedBy) return refuse("bad_signature");
    const signer = message.buyer;
    let settlementTx: Hex | null = null;
    if (a.settlementTx !== undefined && a.settlementTx !== null) {
      if (typeof a.settlementTx !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(a.settlementTx)) return refuse("invalid_arguments");
      settlementTx = a.settlementTx.toLowerCase() as Hex;
    }
    const d = await deploymentStatus();
    const simulated = config.hsp.mode === "simulated";
    const settleChain = Number(message.settlementChainId);

    let settle: Record<string, unknown>;
    if (simulated) {
      settle = { chain: { id: settleChain, name: chainName(settleChain) }, escrow: message.escrow, status: "simulated", tx: null };
    } else if (d.settlement.status === "deployed" && config.settlement.escrow && isAddressEqual(config.settlement.escrow, message.escrow) && settleChain === config.settlement.chainId) {
      settle = { chain: { id: settleChain, name: chainName(settleChain) }, escrow: message.escrow, status: "ready", tx: settleTx(message.escrow, message, sig) };
    } else {
      settle = { chain: { id: settleChain, name: chainName(settleChain) }, escrow: config.settlement.escrow, status: "not_deployed", tx: null };
    }

    const network = simulated ? "HSP QA simulated" : `HSP QA ${chainName(settleChain)}`;
    const zero = `0x${"0".repeat(64)}` as Hex;
    let record: Record<string, unknown>;
    const escrow177 = config.record177.escrow;
    if (d.record177.status !== "deployed" || !escrow177) {
      record = { chain: { id: HSK_CHAIN_ID, name: chainName(HSK_CHAIN_ID) }, escrow: escrow177, status: "not_deployed", settlementNetwork: network, settlementTx: null, tx: null };
    } else if (!simulated && !settlementTx) {
      record = { chain: { id: HSK_CHAIN_ID, name: chainName(HSK_CHAIN_ID) }, escrow: escrow177, status: "waiting_settlement", settlementNetwork: network, settlementTx: null, tx: null };
    } else {
      const ref = simulated ? zero : settlementTx!;
      const tx: TxRequest = recordTx(escrow177, message, sig, network, ref);
      record = { chain: { id: HSK_CHAIN_ID, name: chainName(HSK_CHAIN_ID) }, escrow: escrow177, status: "ready", settlementNetwork: network, settlementTx: ref, tx };
    }
    const { mode, badges } = await modeAndBadges();
    return {
      ok: true,
      card: { kind: "settle_and_record", commitmentId: entry.commitment.id, verdict: entry.verdict.draft.kind, signer: { address: signer, verified: true, kind: signedBy }, settle, record, mode, badges },
    };
  }

  async function swapCard(a: Record<string, unknown>): Promise<ToolAnswer> {
    const entry = await entryFor(a);
    if (isAnswer(entry)) return entry;
    if (typeof a.account !== "string" || !isAddress(a.account, { strict: false })) return refuse("account_invalid");
    let check = entry.verdict?.check ?? entry.check;
    if (!check) {
      const ran = await runCheck(entry);
      if ("ok" in ran) return ran;
      check = ran;
    }
    const kind = entry.verdict?.draft.kind ?? verdictDraft({ verdict: check.sold.verdict, diffBps: check.sold.diffBps }, BigInt(entry.commitment.feeRaw)).kind;
    const built = await buildSwapCard({ check, verdict: kind, account: getAddress(a.account), sellAmount: entry.promise.sellAmount }, market);
    if (!built.ok) return refuse(built.error);
    const { mode, badges } = await modeAndBadges();
    return { ok: true, card: { ...built.card, commitmentId: entry.commitment.id, verdict: kind, mode, badges } };
  }

  // ------------------------------------------------------------------ card actions

  /**
    The flow named by a card action, only together with the commitment that opened it
    (both come from the same payment card). A flow id alone is not enough.
  */
  function ownedFlow(a: Record<string, unknown>): { flowId: string; owner: { commitmentId: string; payer: Address | null; token: string } } | ToolAnswer {
    if (!isFlowId(a.flowId) || !isCommitmentId(a.commitmentId) || typeof a.payToken !== "string" || !/^[0-9a-f]{32}$/u.test(a.payToken)) {
      return refuse("invalid_arguments");
    }
    const owner = flows.get(a.flowId);
    if (!owner || owner.commitmentId !== a.commitmentId || !entries.has(owner.commitmentId)) return refuse("unknown_flow");
    if (!timingSafeEqual(Buffer.from(owner.token, "hex"), Buffer.from(a.payToken, "hex"))) return refuse("unknown_flow");
    return { flowId: a.flowId, owner };
  }

  function confirmedArg(value: unknown): { payTo: Address; payer: Address; amountRaw: string } | null {
    const c = args(value);
    if (!c || typeof c.payTo !== "string" || typeof c.payer !== "string" || typeof c.amountRaw !== "string") return null;
    if (!isAddress(c.payTo, { strict: false }) || !isAddress(c.payer, { strict: false }) || !/^\d{1,78}$/u.test(c.amountRaw)) return null;
    return { payTo: getAddress(c.payTo), payer: getAddress(c.payer), amountRaw: c.amountRaw };
  }

  async function hspPrepare(a: Record<string, unknown>): Promise<ToolAnswer> {
    const owned = ownedFlow(a);
    if ("ok" in owned) return owned;
    if (typeof a.payer !== "string" || !isAddress(a.payer, { strict: false })) return refuse("invalid_arguments");
    const payer = getAddress(a.payer);
    // The first prepare fixes the payer; preparing again (a new quote) is for the same wallet only.
    if (owned.owner.payer && !isAddressEqual(owned.owner.payer, payer)) return refuse("payer_mismatch");
    const flowId = owned.flowId;
    const r = await config.hsp.prepare(flowId, payer);
    if (!r.ok) return hspRefuse(r);
    owned.owner.payer = payer;
    const p = r.value;
    return {
      ok: true,
      card: {
        kind: "hsp_prepare",
        flowId,
        payTo: p.payTo,
        payer: p.payer,
        amount: amountView(BigInt(p.amountRaw), { symbol: "USDC", decimals: p.decimals }),
        amountRaw: p.amountRaw,
        quoteExpiresAt: p.quoteExpiresAt,
        balanceSufficient: p.balanceSufficient,
        typedData: p.typedData,
        ...(await actionMarks()),
      },
    };
  }

  async function hspFinalize(a: Record<string, unknown>): Promise<ToolAnswer> {
    const owned = ownedFlow(a);
    if ("ok" in owned) return owned;
    const flowId = owned.flowId;
    const confirmed = confirmedArg(a.confirmed);
    if (!confirmed || typeof a.signature !== "string" || !isHex(a.signature, { strict: true }) || size(a.signature) !== 65) return refuse("invalid_arguments");
    if (!owned.owner.payer || !isAddressEqual(owned.owner.payer, confirmed.payer)) return refuse("payer_mismatch");
    const r = await config.hsp.finalize(flowId, a.signature as Hex, confirmed);
    if (!r.ok) return hspRefuse(r);
    return { ok: true, card: { kind: "hsp_finalize", flowId, confirm: r.value, ...(await actionMarks()) } };
  }

  async function hspSubmit(a: Record<string, unknown>): Promise<ToolAnswer> {
    const owned = ownedFlow(a);
    if ("ok" in owned) return owned;
    const flowId = owned.flowId;
    const confirmed = confirmedArg(a.confirmed);
    if (!confirmed) return refuse("invalid_arguments");
    if (!owned.owner.payer || !isAddressEqual(owned.owner.payer, confirmed.payer)) return refuse("payer_mismatch");
    const r = await config.hsp.submit(flowId, confirmed);
    if (!r.ok) return hspRefuse(r);
    return { ok: true, card: { kind: "hsp_status", ...flowView(r.value), steps: paySteps(r.value), ready: paymentReady(r.value), ...(await actionMarks()) } };
  }

  async function hspStatus(a: Record<string, unknown>): Promise<ToolAnswer> {
    const owned = ownedFlow(a);
    if ("ok" in owned) return owned;
    const flowId = owned.flowId;
    const r = await config.hsp.status(flowId, a.refresh === true);
    if (!r.ok) return hspRefuse(r);
    return { ok: true, card: { kind: "hsp_status", ...flowView(r.value), steps: paySteps(r.value), ready: paymentReady(r.value), ...(await actionMarks()) } };
  }

  const handlers: Record<string, (a: Record<string, unknown>) => Promise<ToolAnswer>> = {
    seller_commitment: sellerCommitment,
    hsp_pay: hspPay,
    verify_best_execution: verifyBestExecution,
    verdict,
    settle_and_record: settleAndRecord,
    swap_card: swapCard,
    hsp_prepare: hspPrepare,
    hsp_finalize: hspFinalize,
    hsp_submit: hspSubmit,
    hsp_status: hspStatus,
  };

  return {
    tools: HSK_TOOLS,
    names: Object.keys(handlers),
    async run(name: string, input: unknown): Promise<ToolAnswer> {
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      if (!handler) return refuse("unknown_tool");
      const a = args(input);
      if (!a) return refuse("invalid_arguments");
      try {
        return await handler(a);
      } catch {
        // Never leak an internal error text; the card shows our sentence only.
        return { ok: false, error: "internal_error", message: "Something went wrong on the server. Try again." };
      }
    },
    /** For tests: the stored commitment, if any. */
    peek(commitmentId: string) {
      return entries.get(commitmentId) ?? null;
    },
  };
}

export type HskTools = ReturnType<typeof createHskTools>;
