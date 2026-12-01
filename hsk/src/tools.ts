/*
  The six chat tools and the payment card's actions (hsk/README.md, "Tool API").

  `createHskTools(config)` returns `run(name, args)`, which never throws and
  always answers `{ ok: true, card, state?, ... }` or `{ ok: false, error, message }`.

  Nothing is kept in server memory between calls (except a cache of which
  contracts are deployed: 5 minutes, or 10 seconds of one that could not be read). What a call established goes back in `state`
  as signed tokens (state.ts: c commitment, k comparison, p payment, v verdict),
  and the next call for the same commitment presents them in `args.state`. So
  any server instance can take any call, and the same call with the same state
  gives the same answer.
*/

import { encodeFunctionData, getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress, size, type Address, type Hex } from "viem";
import { askBuyerQuotes, buyerCheck, isPromiseCheck, sealBuyerQuotes, soldJudgement, type BuyerCheck, type BuyerFailure, type CheckRow, type PromiseCheck } from "./buyer.ts";
import { isCommitmentId, readBuyerQuotes, readCommitment, type BuyerQuotes, type Commitment } from "./commitment.ts";
import { MAX_COMMITMENT_TOKEN_CHARS, stateBagOf, type StateBag, type StateSigner, type StateSlot } from "./state.ts";
import {
  BASE_CHAIN_ID,
  BASE_USDC,
  BASE_WETH,
  chainName,
  FRESH_QUOTE_BAND_BPS,
  MAX_BLOCK_AGE,
  HSK_CHAIN_ID,
  MAX_SELL_RAW,
  MIN_SELL_RAW,
  NOISE_BAND_BPS,
  PARTIAL_SHARE_K,
  ROUTE_FEE_DECIMALS,
  ROUTE_FEE_USD,
} from "./constants.ts";
import { checkSettlement, readDeployment, recordTx, SETTLEMENT_REASONS, settleTx, type Deployment, type TxRequest } from "./escrow.ts";
import { flowKnownFromJson, isFlowId, paymentReady, type FlowKnown, type HspClient, type HspError, type HspFlow, type HspMode } from "./hsp.ts";
import { promiseFromJson, promiseHash, promiseToJson, promiseTypedDataJson, type RouterPromise, type RouterPromiseJson } from "./promise.ts";
import { rpcCall, type RpcOptions } from "./rpc.ts";
import { promiseBlock } from "./simulate.ts";
import { MIN_MEASURED_ROUTES, offerCommitment, sellerRound, type MarketDeps, type SellerFailure, type SellerOffer } from "./seller.ts";
import type { CommittedRoute } from "./commitment.ts";
import { pickSeller, SELLER_NAMES, SELLER_SOURCES, SELLER_TOLERANCE_BPS, SELLERS_BADGE, SELLERS_NOTE, SELLERS_OPERATOR, type Choice, type SellerId } from "./sellers.ts";
import { buildSwapCard } from "./swap.ts";
import type { quoteOneVendor, VendorFailure } from "./vendors.ts";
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
/** A contract that could not be read is asked about again soon; the read itself is kept short. */
const DEPLOYMENT_UNREAD_TTL_MS = 10_000;
const DEPLOYMENT_READ_TIMEOUT_MS = 5_000;
/** With less than this left on the round's promises, the next seller is asked for a fresh one. */
export const RENEW_UNDER_SEC = 120;
/** The same for the block's age: this many blocks (2 seconds each) before it would be too old to pay for. */
export const RENEW_BLOCK_MARGIN = 60;
/** Payments and verdicts stay usable for a day: settling and recording can come well after the promise expired. */
const LONG_TTL_SEC = 24 * 60 * 60;

/** An offer still open in a round: what is needed to buy from that seller next. Sealed in the commitment's state. */
type OpenOffer = { readonly sellerId: SellerId; readonly id: string; readonly promise: RouterPromiseJson; readonly candidates: readonly CommittedRoute[] };
/** An offer as shown before paying: the hash of the promise, no route and no amount. */
type ShownOffer = { readonly sellerId: SellerId; readonly promiseHash: Hex; readonly toleranceBps: number };
/** A sale of this conversation that ended in a refund: its seller is not picked again. */
type PastSale = {
  readonly sellerId: SellerId;
  readonly commitmentId: string;
  readonly blockNumber: string;
  readonly promisedOut: string;
  readonly measuredOut: string | null;
  readonly shortBps: number | null;
  readonly promiseKept: boolean;
  readonly refundReason: "promise_broken" | "not_best";
};
/** The round a commitment was picked in. Signed and sealed with it, so neither the model nor the visitor chooses who comes next. */
type RoundState = {
  readonly blockHash: Hex;
  readonly shown: readonly ShownOffer[];
  readonly absent: readonly SellerId[];
  readonly open: readonly OpenOffer[];
  /** The buyer's own quotes, taken with the offers: what every sale of this round is measured against. */
  readonly buyer: BuyerQuotes;
  readonly choice: Choice;
  readonly past: readonly PastSale[];
  readonly renewed: boolean;
};

/** What each state slot carries (the payloads of the signed tokens). */
type CommitmentState = { readonly cid: string; readonly commitment: Commitment; readonly round: RoundState };
type CheckState = { readonly cid: string; readonly promiseHash: Hex; readonly check: BuyerCheck };
type PaymentState = { readonly cid: string; readonly promiseHash: Hex; readonly mode: HspMode; readonly known: FlowKnown };
type VerdictDraftJson = Omit<VerdictDraft, "sellerAmount" | "buyerAmount"> & { readonly sellerAmount: string; readonly buyerAmount: string };
type VerdictState = {
  readonly cid: string;
  /** Whether the sold route kept its promise. A verdict signed without it is not used. */
  readonly promiseKept: boolean;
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
  readonly round: RoundState;
  readonly cExpiresAt: number;
  readonly k: { readonly check: BuyerCheck; readonly digest: string } | null;
  readonly p: { readonly known: FlowKnown } | null;
  readonly v: VerdictState | null;
};

/** What a refusal says when it is given no words of its own. */
export const MESSAGES: Readonly<Record<string, string>> = {
  invalid_arguments: "The tool arguments are not in the expected form.",
  unknown_tool: "There is no such tool.",
  promise_block_stale: "The promise is about a block that is too old or not there yet. Ask the sellers for new offers.",
  unsupported_pair: "This demo sells one pair only: USDC to WETH on Base (chain 8453).",
  amount_out_of_range: "The amount must be between 1 and 100 USDC.",
  no_vendor_quotes: "No swap vendor answered with a route. Try again in a minute.",
  block_unavailable: "The node no longer has the promised block. Ask the seller for a new commitment.",
  // Before paying: the sale could not be checked after paying, so it is not offered. After paying: UNCOMPARED.
  not_enough_candidates: "The buyer could not measure enough routes of its own at that block to check a sale, so there is no offer and nothing to pay. Try again in a minute.",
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
  no_best_route: "No route received anything at that block, so there is no TCA record to sign and no verdict. Without a verdict, anyone can return the fee to the buyer after the escrow's deadline.",
  verdict_missing: "Ask for the verdict first (verdict); its signature is what settles.",
  bad_signature: "The verdict signature is not from the buyer who paid.",
  account_invalid: "The account must be an EVM address.",
  no_route: "There is no route to swap through for this verdict.",
  vendor_unavailable: "The swap vendor did not answer for your address. Try again.",
  unknown_flow: "That payment is not the one in this commitment's state.",
  payer_mismatch: "This payment is already being paid from another wallet.",
  seller_not_refunded: "This sale did not end in a refund, so there is no reason to go to the next seller.",
  no_more_sellers: "Every seller's sale in this conversation ended in a refund. Start again to ask them anew.",
};

/** not_enough_candidates after paying. */
const UNCOMPARED = "The promise was kept, but fewer than three routes (one of them the buyer's own) gave something at that block, so there is no comparison and no verdict. Without a verdict, anyone can return the fee to the buyer after the escrow's deadline.";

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
  if (upper === "WETH" || (isAddress(v, { strict: false }) && isAddressEqual(getAddress(v), BASE_WETH.address))) return "WETH";
  return null;
}

/** Tool definitions in the OpenAI function format (DeepInfra's `tools`). */
export const HSK_TOOLS = [
  {
    type: "function",
    function: {
      name: "seller_offers",
      description:
        "Ask three sellers (demo sellers run by DeSpell) for an offer to swap USDC to WETH on Base at block N. Before the fee is paid an offer shows only the seller's name, the tolerance, the fee, the expiry and the hash of its promise: the route, where it comes from and the amount stay sealed. The buyer's own quotes for the later check are taken at the same moment and sealed too. The offers are the same to a buyer, so the hash of block N picks one; nobody chooses. Returns the offers side by side, the pick with the reason, and the pick's commitmentId for the next tools.",
      parameters: {
        type: "object",
        properties: {
          sellToken: { type: "string", description: "Token to sell: USDC (symbol or Base address)." },
          buyToken: { type: "string", description: "Token to buy: WETH (symbol or Base address). Native ETH is not sold." },
          amount: { type: "string", description: "Amount to sell in token units, e.g. \"5\". 1 to 100." },
          chainId: { type: "integer", description: "8453 (Base)." },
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
        "Only after the fee is paid: open the seller's promise and its route, and the buyer's own quotes that were taken from public swap APIs with the offers, and simulate them all at the promised block N. Checking later does not change the answer. Returns the same-block comparison table.",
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
      name: "next_seller",
      description:
        "After a paid sale whose check ended in a refund: go on to the next seller. The same rule (the block's hash) picks among the sellers left; the refunded one is not picked again. Returns the same card as seller_offers with a new commitmentId.",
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

/** What seller_offers takes (`state` and `commitmentId` may be sent along by a page that sends them with every call). */
const SELLER_OFFERS_ARGS: ReadonlySet<string> = new Set(["sellToken", "buyToken", "amount", "chainId", "state", "commitmentId"]);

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
    register: flow.register,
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
  /**
    One contract's deployment, read from its chain and kept for a while. A read that fails is kept only briefly, and
    says nothing about a contract this server has already seen there: a deployed escrow stays where it is.
  */
  function deploymentReader(rpc: RpcOptions | null, escrow: Address | null, chainId: number) {
    let kept: { until: number; value: Deployment } | null = null;
    return async (): Promise<Deployment> => {
      if (kept && now() < kept.until) return kept.value;
      const read = await readDeployment(rpc && { ...rpc, timeoutMs: DEPLOYMENT_READ_TIMEOUT_MS }, escrow, chainId);
      const unread = read.status === "unknown";
      kept = { until: now() + (unread ? DEPLOYMENT_UNREAD_TTL_MS : DEPLOYMENT_TTL_MS), value: unread && kept?.value.status === "deployed" ? kept.value : read };
      return kept.value;
    };
  }
  const readSettlement = deploymentReader(config.settlement.rpc, config.settlement.escrow, config.settlement.chainId);
  const readRecord177 = deploymentReader(config.record177.rpc, config.record177.escrow, HSK_CHAIN_ID);

  async function deploymentStatus() {
    const [settlement, record177] = await Promise.all([readSettlement(), readRecord177()]);
    return { settlement, record177 };
  }

  async function modeAndBadges() {
    const d = await deploymentStatus();
    const badges: string[] = [];
    if (config.hsp.mode === "simulated") badges.push("HSP simulated");
    if (d.settlement.status !== "deployed") badges.push(`Settlement escrow ${d.settlement.status === "unknown" ? "could not be read" : "not deployed"}`);
    if (d.record177.status !== "deployed") badges.push(`HashKey Chain record contract ${d.record177.status === "unknown" ? "could not be read" : "not deployed"}`);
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
    Signs and seals the commitment and its round, at most MAX_COMMITMENT_TOKEN_CHARS. Too large (long vendor calldata),
    it leaves out the sellers' measured routes that are not sold, worst first: this commitment's, then the other
    sellers'. The sold ones stay, and so do the buyer's quotes (one left out would change the verdict), and enough
    routes for a comparison. Null if even that does not fit.
  */
  function signCommitment(commitment: Commitment, round: RoundState): string | null {
    const ttl = Math.max(60, Number(commitment.promise.expiresAt) + LONG_TTL_SEC - nowSec());
    let candidates = [...commitment.candidates];
    let open = round.open.map((o) => ({ ...o, candidates: [...o.candidates] }));
    const enough = (own: number) => own + round.buyer.routes.length >= MIN_MEASURED_ROUTES;
    for (;;) {
      const body = { cid: commitment.id, commitment: { ...commitment, candidates }, round: { ...round, open } } satisfies CommitmentState;
      const token = signer!.sign("c", body, ttl, commitment.id);
      if (token.length <= MAX_COMMITMENT_TOKEN_CHARS) return token;
      const drop = enough(candidates.length - 1) ? candidates.findLastIndex((c) => c.routeHash !== commitment.sold.routeHash) : -1;
      if (drop >= 0) {
        candidates = candidates.filter((_, i) => i !== drop);
        continue;
      }
      // The sold route of an offer is its best: the first of its list.
      const other = open.findLastIndex((o) => o.candidates.length > 1 && enough(o.candidates.length - 1));
      if (other < 0) return null;
      open = open.map((o, i) => (i === other ? { ...o, candidates: o.candidates.slice(0, -1) } : o));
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
  /** `staleK`: what to do with a comparison signed before the promised output was checked: refuse it, or look past it. */
  function load(a: Record<string, unknown>, need: readonly StateSlot[], staleK: "refuse" | "ignore" = "refuse"): Loaded | ToolAnswer {
    if (!signer) return refuse("state_secret_missing");
    if (!isCommitmentId(a.commitmentId)) return refuse("invalid_arguments");
    const bag: StateBag | null = stateBagOf(a.state);
    if (!bag) return refuse("state_invalid");
    for (const slot of need) if (!bag[slot]) return refuse("state_missing", { slot });

    const c = signer.read<CommitmentState>("c", bag.c, a.commitmentId);
    if (!c.ok) return refuse(c.error, { slot: "c" });
    const parsed = readCommitment(c.value.commitment, { routerAddress: c.value.commitment?.promise?.seller ?? "0x", nowSec: nowSec() });
    // A commitment from before there were rounds, or before the buyer's quotes were sealed with them, is refused: the
    // person asks the sellers anew.
    const sealedRound = c.value.round as RoundState | undefined;
    const buyer = readBuyerQuotes(sealedRound?.buyer);
    if (!sealedRound || !buyer || !Array.isArray(sealedRound.shown) || !Array.isArray(sealedRound.absent)) return refuse("state_invalid", { slot: "c" });
    const round: RoundState = { ...sealedRound, buyer };
    // Quotes for another amount could not check the promise: refused here, so before paying too.
    if (!parsed || buyer.sellAmount !== parsed.commitment.promise.sellAmount || !Array.isArray(round.open) || !Array.isArray(round.past) || c.value.cid !== a.commitmentId || parsed.commitment.id !== a.commitmentId) return refuse("state_invalid", { slot: "c" });
    const cid = parsed.commitment.id;
    const promiseHash = parsed.commitment.promiseHash;
    const sameCommitment = (x: { cid?: unknown; promiseHash?: unknown }) => x.cid === cid && typeof x.promiseHash === "string" && x.promiseHash.toLowerCase() === promiseHash;

    let k: Loaded["k"] = null;
    if (bag.k) {
      const read = signer.read<CheckState>("k", bag.k);
      if (!read.ok) return refuse(read.error, { slot: "k" });
      // A comparison from before the promised output was checked has no `promise`: never judged, compared again.
      const stale = !isPromiseCheck(read.value.check?.promise);
      if (stale && staleK === "refuse") return refuse("state_invalid", { slot: "k" });
      if (!stale) {
        if (!sameCommitment(read.value) || read.value.check?.commitmentId !== cid || !Array.isArray(read.value.check?.rows)) return refuse("state_invalid", { slot: "k" });
        k = { check: read.value.check, digest: read.digest };
      }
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
      // A verdict signed before the promise was checked carries no marker; and one that says it was not kept is a refund.
      const keptOk = typeof value.promiseKept === "boolean" && (value.promiseKept || value.draft?.kind === "refund");
      if (!sameCommitment(value) || !digestOk || !keptOk || (p && value.flowId !== p.known.flowId)) return refuse("state_invalid", { slot: "v" });
      v = value;
    }
    const cExp = signer.read<{ exp: number }>("c", bag.c, cid);
    return { commitment: parsed.commitment, promise: parsed.promise, round, cExpiresAt: cExp.ok ? cExp.value.exp : nowSec(), k, p, v };
  }

  /** What was sealed before paying, now shown: the promise in full (its hash is the one shown before paying) and the source. */
  function revealed(loaded: Loaded) {
    return {
      promiseDoc: promiseTypedDataJson(loaded.promise),
      promiseHash: loaded.commitment.promiseHash,
      seller: { id: loaded.commitment.sellerId, name: SELLER_NAMES[loaded.commitment.sellerId], source: SELLER_SOURCES[loaded.commitment.sellerId] },
      route: { to: loaded.commitment.sold.to, routeHash: loaded.commitment.sold.routeHash },
    };
  }

  function rowView(row: CheckRow) {
    return {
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
    };
  }

  function promiseView(promise: PromiseCheck) {
    return {
      promised: amountView(BigInt(promise.promisedOut), BASE_WETH),
      measured: promise.measuredOut === null ? null : amountView(BigInt(promise.measuredOut), BASE_WETH),
      shortBps: promise.shortBps,
      kept: promise.kept,
      noiseBand: promise.noiseBand,
    };
  }

  function comparisonCard(check: BuyerCheck, loaded: Loaded) {
    return {
      kind: "same_block_comparison",
      commitmentId: check.commitmentId,
      ...revealed(loaded),
      chain: { id: BASE_CHAIN_ID, name: "Base" },
      blockNumber: check.blockNumber,
      basis: "WETH received at block N, eth_simulateV1, approve + swap per route",
      toleranceBps: check.toleranceBps,
      rows: check.rows.map(rowView),
      best: check.best ? { label: check.best.label, vendor: check.best.vendor, name: check.best.name, routeHash: check.best.routeHash, out: amountView(BigInt(check.best.out), BASE_WETH) } : null,
      promise: promiseView(check.promise),
      sold: check.sold,
      tca: check.tca ? { message: check.tca, structHash: check.tcaHash } : null,
      vendorFailures: check.vendorFailures.map((f) => ({ vendor: f.vendor, reason: untrusted(f.reason) })),
      checkedAt: check.checkedAt,
    };
  }

  /** The comparison for the commitment, measured now, and its signed token. The routes in it were fixed with the offers. */
  async function runCheck(loaded: Loaded): Promise<{ check: BuyerCheck; token: string; digest: string } | ToolAnswer> {
    const result = await buyerCheck(loaded.commitment, loaded.round.buyer, market);
    if (!result.ok) {
      // Too little to compare: what was measured, and the promise, so the page counts the same (the fee was paid).
      const u = result.uncompared;
      return refuse(result.error satisfies BuyerFailure, u ? { message: UNCOMPARED, uncompared: { ...revealed(loaded), blockNumber: u.blockNumber, rows: u.rows.map(rowView), promise: promiseView(u.promise) } } : {});
    }
    const token = signCheck(loaded, result.check);
    const read = signer!.read<CheckState>("k", token);
    return { check: result.check, token, digest: read.ok ? read.digest : "" };
  }

  // ------------------------------------------------------------------ tools

  function choiceReason(choice: Choice, past: readonly PastSale[]): string {
    const name = SELLER_NAMES[choice.sellerId];
    if (choice.rule === "only_one_left") return `${name} is the only seller left.`;
    const left = past.length > 0 ? " of the sellers left" : "";
    return `The offers are the same to a buyer (tolerance ${SELLER_TOLERANCE_BPS} bps, same fee and expiry), so the hash of block N decides: modulo ${choice.of} gives ${choice.index}${left}, which is ${name}.`;
  }

  async function offersAnswer(commitment: Commitment, round: RoundState): Promise<ToolAnswer> {
    const promise = promiseFromJson(commitment.promise)!;
    const c = signCommitment(commitment, round);
    if (!c) return refuse("commitment_too_large");
    const { mode, badges } = await modeAndBadges();
    const refunded = new Set(round.past.map((p) => p.sellerId));
    const shown = round.shown.map((o) => ({
      sellerId: o.sellerId,
      name: SELLER_NAMES[o.sellerId],
      toleranceBps: o.toleranceBps,
      promiseHash: o.promiseHash,
      status: o.sellerId === commitment.sellerId ? "chosen" : refunded.has(o.sellerId) ? "refunded" : "open",
    }));
    return {
      ok: true,
      commitmentId: commitment.id,
      card: {
        kind: "seller_offers",
        commitmentId: commitment.id,
        chain: { id: BASE_CHAIN_ID, name: "Base" },
        sell: { ...amountView(promise.sellAmount, BASE_USDC), address: BASE_USDC.address },
        buy: { token: BASE_WETH.symbol, address: BASE_WETH.address, decimals: BASE_WETH.decimals },
        blockNumber: promise.blockNumber.toString(),
        // Sealed until the fee is paid: the routes, where they come from, and the promised output.
        offers: [...shown, ...round.absent.map((id) => ({ sellerId: id, name: SELLER_NAMES[id], toleranceBps: null, promiseHash: null, status: "no_offer" }))].sort((x, y) => (x.sellerId < y.sellerId ? -1 : 1)),
        choice: { ...round.choice, name: SELLER_NAMES[round.choice.sellerId], reason: choiceReason(round.choice, round.past) },
        past: round.past.map((p) => ({
          sellerId: p.sellerId,
          name: SELLER_NAMES[p.sellerId],
          commitmentId: p.commitmentId,
          blockNumber: p.blockNumber,
          promised: amountView(BigInt(p.promisedOut), BASE_WETH),
          measured: p.measuredOut === null ? null : amountView(BigInt(p.measuredOut), BASE_WETH),
          shortBps: p.shortBps,
          promiseKept: p.promiseKept,
          refundReason: p.refundReason,
        })),
        renewed: round.renewed,
        demo: { operator: SELLERS_OPERATOR, note: SELLERS_NOTE },
        // The pick: its promise's hash and terms. Nothing that says what it sells.
        seller: { id: commitment.sellerId, name: SELLER_NAMES[commitment.sellerId] },
        toleranceBps: promise.toleranceBps,
        fee: { ...amountView(BigInt(commitment.feeRaw), { symbol: "USDC", decimals: ROUTE_FEE_DECIMALS }), paidVia: "HSP" },
        expiresAt: Number(promise.expiresAt),
        promiseHash: commitment.promiseHash,
        router: { address: promise.seller, signature: null, status: config.hsp.mode === "live" ? "pending_order" : "simulated" },
        mode,
        badges: [SELLERS_BADGE, ...badges],
      },
      state: { c },
    };
  }

  /**
    Asks the sellers not in `past`, and the buyer's own vendors at the same moment, at a fresh block; answers with the
    pick. A round the buyer could not check after paying is not offered.
  */
  async function askSellers(sellAmount: bigint, past: readonly PastSale[], renewed: boolean): Promise<ToolAnswer> {
    const router = await config.hsp.routerAddress();
    if (!router.ok) return hspRefuse(router);
    const quoting = askBuyerQuotes(sellAmount, market);
    const asked = await sellerRound({ sellAmount, routerAddress: router.value, ttlSeconds: config.ttlSeconds, without: past.map((p) => p.sellerId), after: quoting }, market);
    // Which vendor did or did not answer is not in the refusal: it would name a seller's source.
    if (!asked.ok) return refuse(asked.error satisfies SellerFailure);
    const { round } = asked;
    const own = await sealBuyerQuotes(await quoting, sellAmount, round.blockNumber, market);
    if (!own.ok) return refuse(own.error);
    if (round.offers.some((o) => o.candidates.length + own.quotes.routes.length < MIN_MEASURED_ROUTES)) return refuse("not_enough_candidates");
    const choice = pickSeller(round.offers.map((o) => o.sellerId), round.blockHash);
    if (!choice) return refuse("no_more_sellers");
    const pick = round.offers.find((o) => o.sellerId === choice.sellerId)!;
    const shown = round.offers.map((o): ShownOffer => ({ sellerId: o.sellerId, promiseHash: promiseHash(o.promise), toleranceBps: o.promise.toleranceBps }));
    const open = round.offers.filter((o) => o !== pick).map((o): OpenOffer => ({ sellerId: o.sellerId, id: o.id, promise: promiseToJson(o.promise), candidates: o.candidates }));
    return offersAnswer(offerCommitment(pick, round), { blockHash: round.blockHash, shown, absent: round.absent, open, buyer: own.quotes, choice, past, renewed });
  }

  async function sellerOffers(a: Record<string, unknown>): Promise<ToolAnswer> {
    if (!signer) return refuse("state_secret_missing");
    // Nothing in the request changes what a seller does or who is picked.
    if (Object.keys(a).some((key) => !SELLER_OFFERS_ARGS.has(key))) return refuse("invalid_arguments");
    const chainId = typeof a.chainId === "string" && /^\d+$/u.test(a.chainId) ? Number(a.chainId) : a.chainId;
    // WETH only: another asset (native ETH too) is never quietly turned into it.
    if (tokenOf(a.buyToken) !== "WETH") return refuse("invalid_arguments", { field: "buyToken", message: "This demo buys WETH only (the symbol or its Base address)." });
    if (chainId !== BASE_CHAIN_ID || tokenOf(a.sellToken) !== "USDC") return refuse("unsupported_pair");
    const amount = parseAmount(a.amount, BASE_USDC.decimals);
    if (amount === null) return refuse("invalid_arguments");
    if (amount < MIN_SELL_RAW || amount > MAX_SELL_RAW) return refuse("amount_out_of_range");
    return askSellers(amount, [], false);
  }

  /**
    On to the next seller. Open only when the sale in the state was paid and its comparison ends in a refund. Who comes
    next follows from the signed round by the same rule; the refunded seller goes into `past` and is not picked again.
    The refund's own signature may be given before or after: the earlier commitment's state stays with the caller.
  */
  async function nextSeller(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c", "k", "p"]);
    if (isAnswer(loaded)) return loaded;
    const { commitment, round } = loaded;
    const check = loaded.k!.check;
    if (verdictDraft(soldJudgement(check), BigInt(commitment.feeRaw)).kind !== "refund") return refuse("seller_not_refunded");
    const unpaid = await paymentConfirmed(loaded);
    if (unpaid) return unpaid;

    const past: PastSale[] = [
      ...round.past,
      {
        sellerId: commitment.sellerId,
        commitmentId: commitment.id,
        blockNumber: check.blockNumber,
        promisedOut: check.promise.promisedOut,
        measuredOut: check.promise.measuredOut,
        shortBps: check.promise.shortBps,
        promiseKept: check.promise.kept,
        refundReason: check.promise.kept ? "not_best" : "promise_broken",
      },
    ];
    const choice = pickSeller(round.open.map((o) => o.sellerId), round.blockHash);
    if (!choice) return refuse("no_more_sellers");
    // New offers when the ones left could hardly be paid for: about to expire, or about a block nearly too old.
    const head = await headBlock();
    if (head === null) return refuse("block_unavailable");
    const tooOld = head - loaded.promise.blockNumber > BigInt(MAX_BLOCK_AGE - RENEW_BLOCK_MARGIN);
    if (tooOld || Number(commitment.promise.expiresAt) - nowSec() < RENEW_UNDER_SEC) return askSellers(loaded.promise.sellAmount, past, true);

    const next = round.open.find((o) => o.sellerId === choice.sellerId)!;
    const promise = promiseFromJson(next.promise);
    const sold = next.candidates[0];
    if (!promise || !sold) return refuse("state_invalid", { slot: "c" });
    const offer: SellerOffer = { sellerId: next.sellerId, id: next.id, promise, sold, candidates: next.candidates };
    const following = offerCommitment(offer, { createdAt: commitment.createdAt });
    // Checked like any commitment that comes back from a caller.
    if (!readCommitment(following, { routerAddress: promise.seller, nowSec: nowSec() })) return refuse("state_invalid", { slot: "c" });
    return offersAnswer(following, { blockHash: round.blockHash, shown: round.shown, absent: round.absent, open: round.open.filter((o) => o !== next), buyer: round.buyer, choice, past, renewed: false });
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
  /** The block a round would take now (the head minus two), or null when it cannot be read. */
  async function headBlock(): Promise<bigint | null> {
    try {
      return await (market.block ?? (() => promiseBlock(config.baseRpc)))();
    } catch {
      return null;
    }
  }

  /** A promise is paid for only while its block is recent: at most MAX_BLOCK_AGE behind the head, and not ahead of it. */
  async function promiseBlockStale(blockNumber: bigint): Promise<ToolAnswer | null> {
    const head = await headBlock();
    if (head === null) return refuse("block_unavailable");
    return blockNumber > head || head - blockNumber > BigInt(MAX_BLOCK_AGE) ? refuse("promise_block_stale") : null;
  }

  async function hspPay(a: Record<string, unknown>): Promise<ToolAnswer> {
    const loaded = load(a, ["c"]);
    if (isAnswer(loaded)) return loaded;
    if (loaded.p) {
      const existing = await config.hsp.status(loaded.p.known, false);
      return existing.ok ? payCard(loaded, existing.value.flow, existing.value.known) : hspRefuse(existing);
    }
    if (nowSec() > Number(loaded.promise.expiresAt)) return refuse("commitment_expired");
    const stale = await promiseBlockStale(loaded.promise.blockNumber);
    if (stale) return stale;
    // The commitment's signature shows this server's seller made it, so the relay may sign it as the router's promise.
    const opened = await config.hsp.createOrder({ promise: loaded.promise, priceUsd: ROUTE_FEE_USD, flowSeed: signer!.derive(`flow:${loaded.commitment.promiseHash}`) });
    if (!opened.ok) return hspRefuse(opened);
    return payCard(loaded, opened.value.flow, opened.value.known);
  }

  /**
    The order in the state is paid: HSP confirmed it and the escrow registered it. Until then the route, the promised
    output and the source stay sealed, so no answer that shows them comes before this.
  */
  async function paymentConfirmed(loaded: Loaded): Promise<ToolAnswer | null> {
    if (!loaded.p) return refuse("payment_missing");
    const status = await config.hsp.status(loaded.p.known, false);
    if (!status.ok) return hspRefuse(status);
    return paymentReady(status.value.flow) ? null : refuse("payment_not_confirmed", { stage: status.value.flow.stage });
  }

  async function verifyBestExecution(a: Record<string, unknown>): Promise<ToolAnswer> {
    // Old comparisons are ignored here, not refused: a fresh one is measured.
    const loaded = load(a, ["c", "p"], "ignore");
    if (isAnswer(loaded)) return loaded;
    const unpaid = await paymentConfirmed(loaded);
    if (unpaid) return unpaid;
    // A verdict's own comparison is fixed: with both in the state, answer that one instead of measuring again.
    if (loaded.v && loaded.k && loaded.v.kDigest === loaded.k.digest) {
      const { mode, badges } = await modeAndBadges();
      return { ok: true, card: { ...comparisonCard(loaded.k.check, loaded), fixedByVerdict: true, mode, badges } };
    }
    const ran = await runCheck(loaded);
    if (isAnswer(ran)) return ran;
    const { mode, badges } = await modeAndBadges();
    return { ok: true, card: { ...comparisonCard(ran.check, loaded), fixedByVerdict: false, mode, badges }, state: { k: ran.token } };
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

  /**
    Was it the best: the sold route against every route measured at block N. Says nothing about the fee. The first
    number is the difference in the rows (and in the TCA); what the verdict counts of it comes after, when it is less.
    A broken promise is a refund however the route ranked, so then the rank is said and not weighed.
  */
  function bestReason(check: BuyerCheck): string {
    const { sold, blockNumber: block } = check;
    if (sold.verdict === "reverted") return `The sold route reverted at block ${block}.`;
    if (sold.diffBps === null) return `The sold route gave nothing at block ${block}, nor did any other.`;
    if (sold.diffBps === 0) return `The sold route gave the best output found at block ${block}.`;
    const short = `The sold route was ${-sold.diffBps} bps short of the best found at block ${block}`;
    if (!check.promise.kept) return `${short}.`;
    if (sold.verdict === "best") return `${short}, inside what is allowed.`;
    const counted = sold.judgedDiffBps === null || sold.judgedDiffBps === sold.diffBps ? "," : `; ${-sold.judgedDiffBps} bps of that count after the allowance,`;
    return `${short}${counted} ${sold.verdict === "within_tolerance" ? "inside" : "more than"} the promised ${check.toleranceBps} bps.`;
  }

  /** The line that decided the verdict. */
  function reasonFor(draft: Pick<VerdictDraft, "kind" | "sellerShareBps">, check: BuyerCheck): string {
    if (!check.promise.kept) return `${promiseReason(check)} Full refund.`;
    const { sold } = check;
    const judged = Math.abs(sold.judgedDiffBps ?? 0);
    const said = [bestReason(check)];
    // Why less than the whole shortfall counts: one of the buyer's own quotes was ahead of every seller route.
    if (sold.freshAllowance) said.push(`A quote of the buyer's own, taken with the offers, was ahead: up to ${FRESH_QUOTE_BAND_BPS} bps of that are allowed, as quotes and the block are seconds apart.`);
    if (sold.noiseBand) said.push(`The ${judged} bps that count are within the ${NOISE_BAND_BPS} bps noise band, so nothing is taken off the fee.`);
    if (draft.kind === "partial") said.push(`The seller keeps ${draft.sellerShareBps / 100}% of the fee (10000 - ${judged} x ${PARTIAL_SHARE_K}).`);
    if (draft.kind === "refund") said.push("Full refund.");
    return said.join(" ");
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
    if (!paymentReady(flow) || !flow.payer || !flow.amountRaw) return refuse("payment_not_confirmed", { stage: flow.stage });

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
      // What was paid and registered is what the escrow splits; HSP's amount can differ from the promise's fee.
      const draft = verdictDraft(soldJudgement(check), BigInt(flow.amountRaw));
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
        promiseKept: check.promise.kept,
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
        comparison: comparisonCard(check, loaded),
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

    // The hash is the caller's claim: only the settlement network's own receipt makes it this verdict's settlement.
    const settlement = !simulated && settlementTx ? await checkSettlement(config.settlement.rpc, settlementTx, message) : null;
    const ours = !!config.settlement.escrow && isAddressEqual(config.settlement.escrow, message.escrow) && settleChain === config.settlement.chainId;
    const settleAt = { chain: { id: settleChain, name: chainName(settleChain) }, escrow: message.escrow };
    let settle: Record<string, unknown>;
    if (simulated) {
      settle = { ...settleAt, status: "simulated", tx: null };
    } else if (ours && (d.settlement.status === "deployed" || settlement?.ok)) {
      settle = { ...settleAt, status: "ready", tx: settleTx(message.escrow, message, sig) };
    } else {
      // A verdict over another escrow than this server's: whether that one is there was not read.
      settle = { ...settleAt, status: ours ? d.settlement.status : "unknown", tx: null };
    }

    const network = simulated ? "HSP QA simulated" : `HSP QA ${chainName(settleChain)}`;
    const zero = `0x${"0".repeat(64)}` as Hex;
    const escrow177 = config.record177.escrow;
    const recordAt = { chain: { id: HSK_CHAIN_ID, name: chainName(HSK_CHAIN_ID) }, escrow: escrow177, settlementNetwork: network };
    let record: Record<string, unknown>;
    if (d.record177.status !== "deployed" || !escrow177) {
      record = { ...recordAt, status: d.record177.status === "unknown" ? "unknown" : "not_deployed", settlementTx: null, reason: null, tx: null };
    } else if (!simulated && !settlement?.ok) {
      record = { ...recordAt, status: "waiting_settlement", settlementTx: null, reason: settlement ? SETTLEMENT_REASONS[settlement.reason] : null, tx: null };
    } else {
      const ref = simulated ? zero : settlementTx!;
      const tx: TxRequest = recordTx(escrow177, message, sig, network, ref);
      record = { ...recordAt, status: "ready", settlementTx: ref, reason: null, tx };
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
      // A comparison shows the route: only after the fee is paid.
      const unpaid = await paymentConfirmed(loaded);
      if (unpaid) return unpaid;
      const ran = await runCheck(loaded);
      if (isAnswer(ran)) return ran;
      check = ran.check;
      kDigest = ran.digest;
      state.k = ran.token;
    }
    const matched = loaded.v && loaded.v.kDigest === kDigest ? loaded.v : null;
    const kind = matched ? matched.draft.kind : verdictDraft(soldJudgement(check), BigInt(loaded.commitment.feeRaw)).kind;
    // A refund's swap follows the verdict, not the other way round: it is open once the verdict is made from this comparison.
    if (kind === "refund" && (!matched || matched.draft.kind !== "refund")) return refuse("verdict_missing");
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
    seller_offers: sellerOffers,
    next_seller: nextSeller,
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
