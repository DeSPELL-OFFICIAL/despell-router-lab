/*
  The shapes of the HSK tool answers, as written in hsk/README.md "Tool API"
  (DES-656). The chat page draws every card from these values only: the
  model's own words never become a number, an address or a signature on a
  card.

  Only the fields the page reads are typed; the rest of each answer passes
  through untouched.
*/

export type Hex = `0x${string}`;

export const CHAT_TOOLS = ["seller_offers", "hsp_pay", "verify_best_execution", "verdict", "settle_and_record", "next_seller", "swap_card"] as const;
export type ChatToolName = (typeof CHAT_TOOLS)[number];

/** Payment card steps the card drives itself (never the model). */
export const CARD_ACTIONS = ["hsp_prepare", "hsp_finalize", "hsp_submit", "hsp_status"] as const;
export type CardActionName = (typeof CARD_ACTIONS)[number];

export type TokenAmount = { raw: string; formatted: string; token: string };
export type Untrusted = { untrusted_text: string };
/** unknown: it could not be read just now, which says nothing about whether it is there. */
export type ContractMode = "deployed" | "not_deployed" | "unknown";
export type CardMode = { hsp: "live" | "simulated"; contracts: { settlement: ContractMode; record177: ContractMode } };

type CardBase = {
  mode: CardMode;
  badges: string[];
  /** Set only by the chat page's stand-in tools (before the real tool runner lands). Signing stays off. */
  stub?: boolean;
};

export type TypedData = {
  domain: Record<string, unknown>;
  types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
};

export type SellerOffer = {
  sellerId: string;
  name: string;
  /** null for a seller with nothing to offer this time. */
  toleranceBps: number | null;
  promiseHash: Hex | null;
  status: "chosen" | "open" | "refunded" | "no_offer";
};

/** An earlier sale of this conversation that ended in a refund. */
export type PastSale = {
  sellerId: string;
  name: string;
  commitmentId: string;
  blockNumber: string;
  promised: TokenAmount;
  measured: TokenAmount | null;
  shortBps: number | null;
  promiseKept: boolean;
  refundReason: "promise_broken" | "not_best";
};

/**
 * The sellers' offers and the agent's pick, before paying: no route, no source and no amount, only what every seller
 * claims (within toleranceBps of the best at block N) and the hash of the promise that will be opened after payment.
 */
export type OffersCard = CardBase & {
  kind: "seller_offers";
  commitmentId?: string;
  chain: { id: number; name: string };
  sell: TokenAmount & { address: Hex };
  buy: { token: string; address: Hex; decimals: number };
  blockNumber: string;
  offers: SellerOffer[];
  choice: { sellerId: string; name: string; rule: "block_hash" | "only_one_left"; blockHash: Hex; index: number; of: number; reason: string };
  past: PastSale[];
  /** Asked again at a new block because the round was about to expire or its block was getting too old. */
  renewed: boolean;
  demo: { operator: string; note: string };
  /** The pick's terms. */
  toleranceBps: number;
  fee: TokenAmount & { paidVia: string };
  /** Unix seconds. */
  expiresAt: number;
  promiseHash: Hex;
  router: { address: Hex; signature: Hex | null; status: "pending_order" | "verified" | "simulated" };
};

export type PaymentStep = { id: string; state: "todo" | "done" | "run" | "error"; human?: boolean; what?: string; needs?: string };

export type PaymentCard = CardBase & {
  kind: "hsp_payment";
  commitmentId: string;
  flowId: string;
  orderId: Hex;
  price: { usd: string };
  payTo: Hex;
  settlement: { chainId: number; name?: string; network: string; token: Hex; decimals: number };
  router: { address: Hex; signature: Hex | null; status: string };
  stage: string;
  steps: PaymentStep[];
  actions: { prepare: "hsp_prepare"; finalize: "hsp_finalize"; submit: "hsp_submit"; status: "hsp_status" };
};

export type RowVerdict = "best" | "within_tolerance" | "worse" | "reverted";

export type ComparisonRow = {
  label: string;
  sold?: boolean;
  /** Who measured the route: the route sold, the seller's other routes, or the buyer's own quotes, taken with the offers. */
  source?: "sold" | "seller" | "buyer";
  vendor: string;
  name: string;
  out: TokenAmount | null;
  diffBps: number | null;
  verdict: RowVerdict;
  routeHash: Hex;
  gasUsed: number | null;
  revert?: Untrusted | null;
};

export type TcaMessage = {
  chainId: string;
  blockNumber: string;
  routeHash: Hex;
  bestRouteHash: Hex;
  routeOut: string;
  bestOut: string;
  diffBps: number;
};

/** Whether the sold route gave what was promised at block N. `kept` is the tools' answer; the card counts it again. */
export type PromiseResult = {
  promised: TokenAmount;
  /** What the sold route gave; null when it reverted. */
  measured: TokenAmount | null;
  /** 0 when it gave at least what was promised, else how many bps less (rounded up); null when it reverted. */
  shortBps: number | null;
  kept: boolean;
  /** Kept only thanks to the 2 bps noise band. */
  noiseBand: boolean;
};

export type ComparisonCard = CardBase & {
  kind: "same_block_comparison";
  commitmentId?: string;
  chain: { id: number; name: string };
  blockNumber: string;
  basis: string;
  /** What was sealed before paying: the promise in full (it must hash to the one shown then), who sold it and from where. */
  promiseDoc: TypedData;
  promiseHash: Hex;
  seller: { id: string; name: string; source: string };
  /** The route sold, and where its swap is sent. */
  route?: { to: Hex; routeHash: Hex };
  toleranceBps: number;
  rows: ComparisonRow[];
  /** null (with tca) where no route gave anything. */
  best: { label: string; routeHash: Hex; out: TokenAmount } | null;
  promise: PromiseResult;
  sold: {
    verdict: RowVerdict;
    rawVerdict: RowVerdict;
    /** The sold route against the best measured route (the TCA record's diffBps). */
    diffBps: number | null;
    /** Against the seller's own routes only. */
    sellerDiffBps?: number | null;
    /** The shortfall the verdict uses: the buyer's own quotes count only beyond an allowance. */
    judgedDiffBps?: number | null;
    freshAllowance?: boolean;
    noiseBand: boolean;
  };
  tca: { message: TcaMessage; structHash: Hex } | null;
  vendorFailures: Array<{ vendor: string; reason: Untrusted }>;
};

/** What was opened and measured for a paid sale whose promise was kept but that has too little to compare: no verdict. */
export type Uncompared = Pick<ComparisonCard, "promiseDoc" | "promiseHash" | "seller" | "route" | "blockNumber" | "rows" | "promise">;

export type VerdictKind = "buy" | "partial" | "refund";

export type VerdictCard = CardBase & {
  kind: "verdict";
  commitmentId?: string;
  verdict: VerdictKind;
  sellerShareBps: number;
  seller: TokenAmount;
  buyer: TokenAmount;
  reason: string;
  promiseKept: boolean;
  /** Was the promise kept, and was the route the best: two answers, shown separately. */
  why: { promise: string; bestExecution: string };
  comparison: ComparisonCard;
  signer: Hex;
  typedData: TypedData;
  digest: Hex;
};

export type TxRequest = { to: Hex; data: Hex; value: string };

export type SettleCard = CardBase & {
  kind: "settle_and_record";
  commitmentId?: string;
  verdict?: VerdictKind;
  signer: { address: Hex; verified: boolean };
  settle: { chain: { id: number; name: string }; escrow: Hex | null; status: "ready" | "not_deployed" | "simulated" | "unknown"; tx: TxRequest | null };
  record: {
    chain: { id: number; name: string };
    escrow: Hex | null;
    status: "ready" | "waiting_settlement" | "not_deployed" | "unknown";
    settlementNetwork: string;
    /** The settlement the tools checked on its chain; null before one. Zero for a simulated payment. */
    settlementTx: Hex | null;
    /** Why a settlement given to the tools was not taken. */
    reason?: string | null;
    tx: TxRequest | null;
  };
};

export type SwapStep = { kind: "approve"; tx: TxRequest; spender: Hex; amount: string } | { kind: "swap"; tx: TxRequest };

export type SwapCardValues = CardBase & {
  kind: "swap_card";
  commitmentId?: string;
  chain: { id: number; name: string };
  account: Hex;
  which: "bought" | "best_found";
  route: { vendor: string; name: string };
  sends: TokenAmount;
  /** From the simulation; null when it did not pass. */
  receives: TokenAmount | null;
  minReceives?: TokenAmount | null;
  steps: SwapStep[];
  simulation: { status: "passed" | "failed"; block: string; reason: Untrusted | null };
  /** Unix seconds: the card builds and simulates again when this is older than 30 seconds at signing time. */
  builtAt?: number;
};

export type AnyCard = OffersCard | PaymentCard | ComparisonCard | VerdictCard | SettleCard | SwapCardValues;

export type ToolAnswer<C = AnyCard> =
  /** state: signed tokens for the slots this call changed (state.ts); never shown to the model. */
  | ({ ok: true; card: C; commitmentId?: string; state?: Record<string, string> } & Record<string, unknown>)
  | { ok: false; error: string; message: string; uncompared?: Uncompared };

export type RunTool = (name: string, args: Record<string, unknown>) => Promise<ToolAnswer>;
