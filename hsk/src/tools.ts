/*
  The six chat tools and the payment card's actions (hsk/README.md, "Tool API").

  `createHskTools(config)` returns `run(name, args)`, which never throws and
  always answers `{ ok: true, card, state?, ... }` or `{ ok: false, error, message }`.

  Nothing is kept in server memory between calls (except a 5-minute cache of
  which contracts are deployed). What a call established goes back in `state`
  as signed tokens (state.ts: c commitment, k comparison, p payment, v verdict),
  and the next call for the same commitment presents them in `args.state`. So
  any server instance can take any call, and the same call with the same state
  gives the same answer.
*/

import { encodeFunctionData, getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress, size, type Address, type Hex } from "viem";
import { buyerCheck, isPromiseCheck, soldJudgement, type BuyerCheck, type BuyerFailure } from "./buyer.ts";
import { isCommitmentId, isScene, readCommitment, type Commitment, type Scene } from "./commitment.ts";
import { MAX_COMMITMENT_TOKEN_CHARS, stateBagOf, type StateBag, type StateSigner, type StateSlot } from "./state.ts";
import {
  BASE_CHAIN_ID,
  BASE_USDC,
  BASE_WETH,
  chainName,
  FRESH_QUOTE_BAND_BPS,
  HSK_CHAIN_ID,
  MAX_SELL_RAW,
  MIN_SELL_RAW,
  PARTIAL_SHARE_K,
  ROUTE_FEE_DECIMALS,
  ROUTE_FEE_USD,
} from "./constants.ts";
import { readDeployment, recordTx, settleTx, type Deployment, type TxRequest } from "./escrow.ts";
import { flowKnownFromJson, isFlowId, paymentReady, type FlowKnown, type HspClient, type HspError, type HspFlow, type HspMode } from "./hsp.ts";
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
  /** Signs and checks the state tokens. Null: every tool that needs state refuses (state_secret_missing). */
  readonly state: StateSigner | null;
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

const DEPLOYMENT_TTL_MS = 5 * 60_000;
/** Payments and verdicts stay usable for a day: settling and recording can come well after the promise expired. */
const LONG_TTL_SEC = 24 * 60 * 60;

/** What each state slot carries (the payloads of the signed tokens). */
type CommitmentState = { readonly cid: string; readonly commitment: Commitment };
type CheckState = { readonly cid: string; readonly promiseHash: Hex; readonly check: BuyerCheck };
type PaymentState = { readonly cid: string; readonly promiseHash: Hex; readonly mode: HspMode; readonly known: FlowKnown };
type VerdictDraftJson = Omit<VerdictDraft, "sellerAmount" | "buyerAmount"> & { readonly sellerAmount: string; readonly buyerAmount: string };
type VerdictState = {
  readonly cid: string;
  readonly promiseHash: Hex;
  readonly flowId: string;
  /** sha256 of the comparison token the verdict was made from. */
  readonly kDigest: string;
  readonly draft: VerdictDraftJson;
  readonly message: VerdictMessageJson;
  readonly digest: Hex;
};

/** The state of one commitment, read and checked. */
type Loaded = {
  readonly commitment: Commitment;
  readonly promise: RouterPromise;
  readonly cExpiresAt: number;
  readonly k: { readonly check: BuyerCheck; readonly digest: string } | null;
  readonly p: { readonly known: FlowKnown } | null;
  readonly v: VerdictState | null;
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
  state_missing: "This step needs the state of an earlier step of this commitment (args.state); it is not there.",
  state_invalid: "The state does not check out (not signed by this server, altered, or from another commitment or payment).",
  state_expired: "The state has expired. Ask the seller for a new commitment.",
  state_secret_missing: "This server has no state secret set (HSK_STATE_SECRET), so it cannot keep the flow. Nothing was done.",
  commitment_too_large: "The sold route's calldata is too large to carry. Ask the seller for a new commitment.",
  commitment_expired: "The promise has expired. Ask the seller for a new commitment.",
  payment_missing: "Pay the route fee first (hsp_pay): the verdict names the escrow order of that payment.",
  payment_not_confirmed: "The HSP payment is not confirmed and registered with the escrow yet.",
  no_best_route: "No route received anything at that block, so there is no TCA record to sign.",
  verdict_missing: "Ask for the verdict first (verdict); its signature is what settles.",
  bad_signature: "The verdict signature is not from the buyer who paid.",
  account_invalid: "The account must be an EVM address.",
  no_route: "There is no route to swap through for this verdict.",
  vendor_unavailable: "The swap vendor did not answer for your address. Try again.",
  unknown_flow: "That payment is not the one in this commitment's state.",
  payer_mismatch: "This payment is already being paid from another wallet.",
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
        properties: { commitmentId: { type: "string" } },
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
        properties: { commitmentId: { type: "string" } },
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
        properties: { commitmentId: { type: "string" } },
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
  const nowSec = () => Math.floor(now() / 1000);
  const market: MarketDeps & { readonly quoteOne?: typeof quoteOneVendor } = { rpc: config.baseRpc, now, ...config.market };
  const signer = config.state;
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

  // ------------------------------------------------------------------ state

  function isAnswer(value: unknown): value is ToolAnswer {
    return !!value && typeof value === "object" && "ok" in value;
  }

  /**
    Signs the commitment, at most MAX_COMMITMENT_TOKEN_CHARS. Too large (long vendor calldata), it leaves out the
    seller's routes that gave the least, one at a time, never the sold route or the seller's best: those decide
    the comparison against the seller's own routes. Null if even that does not fit.
  */
  function signCommitment(commitment: Commitment): string | null {
    const ttl = Math.max(60, Number(commitment.promise.expiresAt) + LONG_TTL_SEC - nowSec());
    let candidates = [...commitment.candidates];
    for (;;) {
      const token = signer!.sign("c", { cid: commitment.id, commitment: { ...commitment, candidates } } satisfies CommitmentState, ttl);
      if (token.length <= MAX_COMMITMENT_TOKEN_CHARS) return token;
      const drop = candidates.findLastIndex((c, i) => i > 0 && c.routeHash !== commitment.sold.routeHash);
      if (drop < 0) return null;
      candidates = candidates.filter((_, i) => i !== drop);
    }
  }
  function signCheck(loaded: Loaded, check: BuyerCheck): string {
    return signer!.sign("k", { cid: loaded.commitment.id, promiseHash: loaded.commitment.promiseHash, check } satisfies CheckState, Math.max(60, loaded.cExpiresAt - nowSec()));
  }
  function signPayment(loaded: Loaded, known: FlowKnown): string {
    return signer!.sign("p", { cid: loaded.commitment.id, promiseHash: loaded.commitment.promiseHash, mode: config.hsp.mode, known } satisfies PaymentState, LONG_TTL_SEC);
  }
  function signVerdict(state: VerdictState): string {
    return signer!.sign("v", state, LONG_TTL_SEC);
  }

  /**
    Reads `args.state` for the commitment named by `args.commitmentId`: the slots in `need` must be there, the others
    are read when present. Every slot must carry this server's signature, be unexpired, and name the same commitment
    (and promise hash); a payment must be from this HSP mode; a verdict must name the payment it was made for.
  */
  function load(a: Record<string, unknown>, need: readonly StateSlot[]): Loaded | ToolAnswer {
    if (!signer) return refuse("state_secret_missing");
    if (!isCommitmentId(a.commitmentId)) return refuse("invalid_arguments");
    const bag: StateBag | null = stateBagOf(a.state);
    if (!bag) return refuse("state_invalid");
    for (const slot of need) if (!bag[slot]) return refuse("state_missing", { slot });

    const c = signer.read<CommitmentState>("c", bag.c);
    if (!c.ok) return refuse(c.error, { slot: "c" });
    const parsed = readCommitment(c.value.commitment, { routerAddress: c.value.commitment?.promise?.seller ?? "0x", nowSec: nowSec() });
    if (!parsed || c.value.cid !== a.commitmentId || parsed.commitment.id !== a.commitmentId) return refuse("state_invalid", { slot: "c" });
    const cid = parsed.commitment.id;
    const promiseHash = parsed.commitment.promiseHash;
    const sameCommitment = (x: { cid?: unknown; promiseHash?: unknown }) => x.cid === cid && typeof x.promiseHash === "string" && x.promiseHash.toLowerCase() === promiseHash;

    let k: Loaded["k"] = null;
    if (bag.k) {
      const read = signer.read<CheckState>("k", bag.k);
      if (!read.ok) return refuse(read.error, { slot: "k" });
      // A comparison from before the promised output was checked has no `promise`: never judged, compared again.
      if (!sameCommitment(read.value) || read.value.check?.commitmentId !== cid || !Array.isArray(read.value.check?.rows) || !isPromiseCheck(read.value.check.promise)) return refuse("state_invalid", { slot: "k" });
      k = { check: read.value.check, digest: read.digest };
    }
    let p: Loaded["p"] = null;
    if (bag.p) {
      const read = signer.read<PaymentState>("p", bag.p);
      if (!read.ok) return refuse(read.error, { slot: "p" });
      const known = flowKnownFromJson(read.value.known);
      if (!sameCommitment(read.value) || read.value.mode !== config.hsp.mode || !known || known.promiseHash !== promiseHash) return refuse("state_invalid", { slot: "p" });
      p = { known };
    }
    let v: Loaded["v"] = null;
    if (bag.v) {
      const read = signer.read<VerdictState>("v", bag.v);
      if (!read.ok) return refuse(read.error, { slot: "v" });
      const value = read.value;
      let digestOk = false;
      try {
        digestOk = verdictDigest(value.message) === value.digest;
      } catch {
        digestOk = false;
      }
      if (!sameCommitment(value) || !digestOk || (p && value.flowId !== p.known.flowId)) return refuse("state_invalid", { slot: "v" });
      v = value;
    }
    const cExp = signer.read<{ exp: number }>("c", bag.c);
    return { commitment: parsed.commitment, promise: parsed.promise, cExpiresAt: cExp.ok ? cExp.value.exp : nowSec(), k, p, v };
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
        source: row.source,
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
      promise: {
        promised: amountView(BigInt(check.promise.promisedOut), BASE_WETH),
        measured: check.promise.measuredOut === null ? null : amountView(BigInt(check.promise.measuredOut), BASE_WETH),
        shortBps: check.promise.shortBps,
        kept: check.promise.kept,
        noiseBand: check.promise.noiseBand,
      },
      sold: check.sold,
      tca: check.tca ? { message: check.tca, structHash: check.tcaHash } : null,
      vendorFailures: check.vendorFailures.map((f) => ({ vendor: f.vendor, reason: untrusted(f.reason) })),
      checkedAt: check.checkedAt,
    };
  }

  /** A fresh comparison for the commitment, and its signed token. */
  async function runCheck(loaded: Loaded): Promise<{ check: BuyerCheck; token: string; digest: string } | ToolAnswer> {
    const result = await buyerCheck(loaded.commitment, market);
    if (!result.ok) return refuse(result.error satisfies BuyerFailure);
    const token = signCheck(loaded, result.check);
    const read = signer!.read<CheckState>("k", token);
    return { check: result.check, token, digest: read.ok ? read.digest : "" };
  }

  // ------------------------------------------------------------------ tools

  async function sellerCommitment(a: Record<string, unknown>): Promise<ToolAnswer> {
    if (!signer) return refuse("state_secret_missing");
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
    const { commitment, promise } = sold;
    const c = signCommitment(commitment);
    if (!c) return refuse("commitment_too_large");
    const { mode, badges } = await modeAndBadges();
    return {
      ok: true,
      commitmentId: commitment.id,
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
      state: { c },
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

  async function payCard(loaded: Loaded, flow: HspFlow, known: FlowKnown): Promise<ToolAnswer> {
    const { mode, badges } = await modeAndBadges();
    return {
      ok: true,
      card: {
        kind: "hsp_payment",
        commitmentId: loaded.commitment.id,
        ...flowView(flow),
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
      state: { p: signPayment(loaded, known) },
    };
  }

  /**
    With a payment in the state, hsp_pay only reports that payment (it never opens a second order for a caller who
    holds one). Without one it opens an order. A caller who calls again without the payment state opens another
    order: no money moves (that order is never paid), and every later step uses the payment state the caller holds.
  */
  async function hspPay(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c"]);
    if (isAnswer(loaded)) return loaded;
    if (loaded.p) {
      const existing = await config.hsp.status(loaded.p.known, false);
      return existing.ok ? payCard(loaded, existing.value.flow, existing.value.known) : hspRefuse(existing);
    }
    if (nowSec() > Number(loaded.promise.expiresAt)) return refuse("commitment_expired");
    // The commitment's signature shows this server's seller made it, so the relay may sign it as the router's promise.
    const opened = await config.hsp.createOrder({ promise: loaded.promise, priceUsd: ROUTE_FEE_USD, flowSeed: signer!.derive(`flow:${loaded.commitment.promiseHash}`) });
    if (!opened.ok) return hspRefuse(opened);
    return payCard(loaded, opened.value.flow, opened.value.known);
  }

  async function verifyBestExecution(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c"]);
    if (isAnswer(loaded)) return loaded;
    // A verdict's own comparison is fixed: with both in the state, answer that one instead of measuring again.
    if (loaded.v && loaded.k && loaded.v.kDigest === loaded.k.digest) {
      const { mode, badges } = await modeAndBadges();
      return { ok: true, card: { ...comparisonCard(loaded.k.check), fixedByVerdict: true, mode, badges } };
    }
    const ran = await runCheck(loaded);
    if (isAnswer(ran)) return ran;
    const { mode, badges } = await modeAndBadges();
    return { ok: true, card: { ...comparisonCard(ran.check), fixedByVerdict: false, mode, badges }, state: { k: ran.token } };
  }

  /** Was the promise kept: the sold route's output at block N against what was promised. */
  function promiseReason(check: BuyerCheck): string {
    const { promise, blockNumber: block } = check;
    const promised = amountView(BigInt(promise.promisedOut), BASE_WETH).formatted;
    if (promise.measuredOut === null) return `The seller promised at least ${promised} WETH at block ${block}; the sold route reverted there: the promise was broken.`;
    const measured = amountView(BigInt(promise.measuredOut), BASE_WETH).formatted;
    const short = Math.abs(promise.shortBps ?? 0);
    if (!promise.kept) return `The seller promised at least ${promised} WETH at block ${block}; the sold route gave ${measured} WETH, ${short} bps less: the promise was broken.`;
    if (promise.noiseBand) return `The seller promised at least ${promised} WETH at block ${block}; the sold route gave ${measured} WETH, ${short} bps less, within the 2 bps noise band: the promise counts as kept.`;
    return `The seller promised at least ${promised} WETH at block ${block}; the sold route gave ${measured} WETH: the promise was kept.`;
  }

  /** Was it the best: the sold route against every route measured at block N. Says nothing about the fee. */
  function bestReason(check: BuyerCheck): string {
    const block = check.blockNumber;
    const judged = Math.abs(check.sold.judgedDiffBps ?? 0);
    if (check.sold.verdict === "reverted") return `The sold route reverted at block ${block}.`;
    if (check.sold.verdict === "best") return check.sold.noiseBand ? `The sold route was ${judged} bps short of the best at block ${block}, within the 2 bps noise band.` : `The sold route gave the best output at block ${block}${check.sold.freshAllowance ? ", counting the freshness allowance" : ""}.`;
    const side = check.sold.verdict === "within_tolerance" ? "within" : "beyond";
    return `The sold route was ${judged} bps short of the best at block ${block}, ${side} the promised ${check.toleranceBps} bps.`;
  }

  /** The line that decided the verdict. */
  function reasonFor(draft: Pick<VerdictDraft, "kind" | "sellerShareBps">, check: BuyerCheck): string {
    if (!check.promise.kept) return `${promiseReason(check)} Full refund.`;
    const block = check.blockNumber;
    const judged = Math.abs(check.sold.judgedDiffBps ?? 0);
    // When a fresh buyer quote decided the shortfall, say how it was counted.
    const fresh = check.sold.freshAllowance
      ? ` (a quote fetched after block ${block} gave ${Math.abs(check.sold.diffBps ?? 0)} bps more; ${FRESH_QUOTE_BAND_BPS} bps of that are allowed for freshness)`
      : "";
    if (draft.kind === "buy") {
      if (check.sold.noiseBand) return `The sold route was ${judged} bps short of the best at block ${block}${fresh}, within the 2 bps noise band: counted as best.`;
      return `The sold route gave the best output at block ${block}${fresh}.`;
    }
    if (draft.kind === "partial") {
      return `The sold route was ${judged} bps short of the best at block ${block}${fresh}, within the promised ${check.toleranceBps} bps: the seller keeps ${draft.sellerShareBps / 100}% of the fee (10000 + diffBps x ${PARTIAL_SHARE_K}).`;
    }
    return `The sold route was ${judged} bps short of the best at block ${block}${fresh}, beyond the promised ${check.toleranceBps} bps: full refund.`;
  }

  /**
    The verdict follows from the comparison and the payment in the state, and nothing else: the same k and p give
    the same verdict and digest on any instance, any number of times. A verdict already in the state for that same
    comparison and payment is returned as it is.
  */
  async function verdict(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c", "p"]);
    if (isAnswer(loaded)) return loaded;
    const known = loaded.p!.known;
    const status = await config.hsp.status(known, false);
    if (!status.ok) return hspRefuse(status);
    const flow = status.value.flow;
    if (!paymentReady(flow) || !flow.payer) return refuse("payment_not_confirmed", { stage: flow.stage });

    const state: Record<string, string> = { p: signPayment(loaded, status.value.known) };
    let check: BuyerCheck;
    let kDigest: string;
    if (loaded.k) {
      check = loaded.k.check;
      kDigest = loaded.k.digest;
    } else {
      const ran = await runCheck(loaded);
      if (isAnswer(ran)) return ran;
      check = ran.check;
      kDigest = ran.digest;
      state.k = ran.token;
    }

    let made: VerdictState;
    if (loaded.v && loaded.v.kDigest === kDigest && loaded.v.flowId === flow.flowId) {
      made = loaded.v;
    } else {
      if (!check.tca) return refuse("no_best_route");
      const paid = flow.amountRaw ? BigInt(flow.amountRaw) : BigInt(loaded.commitment.feeRaw);
      const draft = verdictDraft(soldJudgement(check), paid);
      const message: VerdictMessageJson = {
        orderId: flow.orderId,
        buyer: flow.payer,
        promiseHash: loaded.commitment.promiseHash,
        settlementChainId: String(flow.chainId),
        escrow: flow.payTo,
        kind: draft.kindCode,
        sellerShareBps: draft.sellerShareBps,
        tca: check.tca,
      };
      made = {
        cid: loaded.commitment.id,
        promiseHash: loaded.commitment.promiseHash,
        flowId: flow.flowId,
        kDigest,
        draft: { ...draft, sellerAmount: draft.sellerAmount.toString(), buyerAmount: draft.buyerAmount.toString() },
        message,
        digest: verdictDigest(message),
      };
    }
    state.v = signVerdict(made);
    const { mode, badges } = await modeAndBadges();
    const token = { symbol: "USDC", decimals: flow.decimals };
    return {
      ok: true,
      card: {
        kind: "verdict",
        commitmentId: loaded.commitment.id,
        verdict: made.draft.kind,
        sellerShareBps: made.draft.sellerShareBps,
        clamped: made.draft.clamped,
        seller: amountView(BigInt(made.draft.sellerAmount), token),
        buyer: amountView(BigInt(made.draft.buyerAmount), token),
        reason: reasonFor(made.draft, check),
        promiseKept: check.promise.kept,
        why: { promise: promiseReason(check), bestExecution: bestReason(check) },
        comparison: comparisonCard(check),
        signer: made.message.buyer,
        typedData: verdictTypedDataJson(made.message),
        digest: made.digest,
        mode,
        badges,
      },
      state,
    };
  }

  /** The signature is checked against the verdict in the state: the verdict signed is the verdict settled. */
  async function settleAndRecord(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c", "v"]);
    if (isAnswer(loaded)) return loaded;
    const made = loaded.v!;
    const sig = a.verdictSig;
    // 65 bytes for an account; contract wallets (ERC-1271) may return longer signatures.
    if (typeof sig !== "string" || !isHex(sig, { strict: true }) || size(sig) < 65 || size(sig) > 4096) return refuse("bad_signature");
    const { message, digest } = made;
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
    const signer_ = message.buyer;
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
      card: { kind: "settle_and_record", commitmentId: loaded.commitment.id, verdict: made.draft.kind, signer: { address: signer_, verified: true, kind: signedBy }, settle, record, mode, badges },
    };
  }

  async function swapCard(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c"]);
    if (isAnswer(loaded)) return loaded;
    if (typeof a.account !== "string" || !isAddress(a.account, { strict: false })) return refuse("account_invalid");
    const state: Record<string, string> = {};
    let check: BuyerCheck;
    let kDigest: string;
    if (loaded.k) {
      check = loaded.k.check;
      kDigest = loaded.k.digest;
    } else {
      const ran = await runCheck(loaded);
      if (isAnswer(ran)) return ran;
      check = ran.check;
      kDigest = ran.digest;
      state.k = ran.token;
    }
    const kind = loaded.v && loaded.v.kDigest === kDigest ? loaded.v.draft.kind : verdictDraft(soldJudgement(check), BigInt(loaded.commitment.feeRaw)).kind;
    const built = await buildSwapCard({ check, verdict: kind, account: getAddress(a.account), sellAmount: loaded.promise.sellAmount }, market);
    if (!built.ok) return refuse(built.error);
    const { mode, badges } = await modeAndBadges();
    return { ok: true, card: { ...built.card, commitmentId: loaded.commitment.id, verdict: kind, mode, badges }, ...(state.k ? { state } : {}) };
  }

  // ------------------------------------------------------------------ card actions

  /** The payment named by a card action: it must be the one in the state (the state is the permission). */
  function loadPayment(a: Record<string, unknown>): (Loaded & { known: FlowKnown }) | ToolAnswer {
    const loaded = load(a, ["c", "p"]);
    if (isAnswer(loaded)) return loaded;
    if (!isFlowId(a.flowId) || a.flowId !== loaded.p!.known.flowId) return refuse("unknown_flow");
    return { ...loaded, known: loaded.p!.known };
  }

  function confirmedArg(value: unknown): { payTo: Address; payer: Address; amountRaw: string } | null {
    const c = args(value);
    if (!c || typeof c.payTo !== "string" || typeof c.payer !== "string" || typeof c.amountRaw !== "string") return null;
    if (!isAddress(c.payTo, { strict: false }) || !isAddress(c.payer, { strict: false }) || !/^\d{1,78}$/u.test(c.amountRaw)) return null;
    return { payTo: getAddress(c.payTo), payer: getAddress(c.payer), amountRaw: c.amountRaw };
  }

  async function hspPrepare(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = loadPayment(a);
    if (isAnswer(loaded)) return loaded;
    if (typeof a.payer !== "string" || !isAddress(a.payer, { strict: false })) return refuse("invalid_arguments");
    const payer = getAddress(a.payer);
    // The first prepare fixes the payer in the payment state; preparing again (a new quote) is for that wallet only.
    if (loaded.known.payer && !isAddressEqual(loaded.known.payer, payer)) return refuse("payer_mismatch");
    const r = await config.hsp.prepare(loaded.known, payer);
    if (!r.ok) return hspRefuse(r);
    const p = r.value.prepared;
    return {
      ok: true,
      card: {
        kind: "hsp_prepare",
        flowId: loaded.known.flowId,
        payTo: p.payTo,
        payer: p.payer,
        amount: amountView(BigInt(p.amountRaw), { symbol: "USDC", decimals: p.decimals }),
        amountRaw: p.amountRaw,
        quoteExpiresAt: p.quoteExpiresAt,
        balanceSufficient: p.balanceSufficient,
        typedData: p.typedData,
        ...(await actionMarks()),
      },
      state: { p: signPayment(loaded, r.value.known) },
    };
  }

  async function hspFinalize(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = loadPayment(a);
    if (isAnswer(loaded)) return loaded;
    const confirmed = confirmedArg(a.confirmed);
    if (!confirmed || typeof a.signature !== "string" || !isHex(a.signature, { strict: true }) || size(a.signature) !== 65) return refuse("invalid_arguments");
    if (!loaded.known.payer || !isAddressEqual(loaded.known.payer, confirmed.payer)) return refuse("payer_mismatch");
    const r = await config.hsp.finalize(loaded.known, a.signature as Hex, confirmed);
    if (!r.ok) return hspRefuse(r);
    return {
      ok: true,
      card: { kind: "hsp_finalize", flowId: loaded.known.flowId, confirm: r.value.confirm, ...(await actionMarks()) },
      state: { p: signPayment(loaded, r.value.known) },
    };
  }

  async function hspSubmit(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = loadPayment(a);
    if (isAnswer(loaded)) return loaded;
    const confirmed = confirmedArg(a.confirmed);
    if (!confirmed) return refuse("invalid_arguments");
    if (!loaded.known.payer || !isAddressEqual(loaded.known.payer, confirmed.payer)) return refuse("payer_mismatch");
    const r = await config.hsp.submit(loaded.known, confirmed);
    if (!r.ok) return hspRefuse(r);
    const flow = r.value.flow;
    return {
      ok: true,
      card: { kind: "hsp_status", ...flowView(flow), steps: paySteps(flow), ready: paymentReady(flow), ...(await actionMarks()) },
      state: { p: signPayment(loaded, r.value.known) },
    };
  }

  async function hspStatus(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = loadPayment(a);
    if (isAnswer(loaded)) return loaded;
    const r = await config.hsp.status(loaded.known, a.refresh === true);
    if (!r.ok) return hspRefuse(r);
    const flow = r.value.flow;
    return {
      ok: true,
      card: { kind: "hsp_status", ...flowView(flow), steps: paySteps(flow), ready: paymentReady(flow), ...(await actionMarks()) },
      state: { p: signPayment(loaded, r.value.known) },
    };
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
  };
}

export type HskTools = ReturnType<typeof createHskTools>;
