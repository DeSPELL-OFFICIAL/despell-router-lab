/*
  The shapes of the HSK tool answers, as written in hsk/README.md "Tool API"
  (DES-656). The chat page draws every card from these values only: the
  model's own words never become a number, an address or a signature on a
  card.

  Only the fields the page reads are typed; the rest of each answer passes
  through untouched.
*/

export type Hex = `0x${string}`;

export const CHAT_TOOLS = ["seller_commitment", "hsp_pay", "verify_best_execution", "verdict", "settle_and_record", "swap_card"] as const;
export type ChatToolName = (typeof CHAT_TOOLS)[number];

/** Payment card steps the card drives itself (never the model). */
export const CARD_ACTIONS = ["hsp_prepare", "hsp_finalize", "hsp_submit", "hsp_status"] as const;
export type CardActionName = (typeof CARD_ACTIONS)[number];

export const SCENES = ["good", "partial", "bad"] as const;
export type Scene = (typeof SCENES)[number];

export type TokenAmount = { raw: string; formatted: string; token: string };
export type Untrusted = { untrusted_text: string };
export type ContractMode = "deployed" | "not_deployed";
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

export type CommitmentCard = CardBase & {
  kind: "seller_commitment";
  commitmentId?: string;
  scene: Scene;
  chain: { id: number; name: string };
  sell: TokenAmount & { address: Hex };
  buy: { token: string; address: Hex; decimals: number };
  blockNumber: string;
  promisedOut: TokenAmount;
  toleranceBps: number;
  fee: TokenAmount & { paidVia: string };
  /** Unix seconds. */
  expiresAt: number;
  route: { vendor: string; name: string; to: Hex; routeHash: Hex };
  sellerRanking: Array<{ vendor: string; name: string; out: TokenAmount | null; diffBps: number | null }>;
  promise: TypedData;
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
  settlement: { chainId: number; network: string; token: Hex; decimals: number };
  router: { address: Hex; signature: Hex | null; status: string };
  stage: string;
  steps: PaymentStep[];
  actions: { prepare: "hsp_prepare"; finalize: "hsp_finalize"; submit: "hsp_submit"; status: "hsp_status" };
};

export type RowVerdict = "best" | "within_tolerance" | "worse" | "reverted";

export type ComparisonRow = {
  label: string;
  sold?: boolean;
  /** Who measured the route: the route sold, the seller's other routes, or the buyer's own fresh quotes. */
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
  toleranceBps: number;
  rows: ComparisonRow[];
  best: { label: string; routeHash: Hex; out: TokenAmount };
  promise: PromiseResult;
  sold: {
    verdict: RowVerdict;
    rawVerdict: RowVerdict;
    /** The sold route against the best measured route (the TCA record's diffBps). */
    diffBps: number | null;
    /** Against the seller's own routes only. */
    sellerDiffBps?: number | null;
    /** The shortfall the verdict uses: fresh buyer quotes count only beyond an allowance. */
    judgedDiffBps?: number | null;
    freshAllowance?: boolean;
    noiseBand: boolean;
  };
  tca: { message: TcaMessage; structHash: Hex };
  vendorFailures: Array<{ vendor: string; reason: Untrusted }>;
};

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
  signer: { address: Hex; verified: boolean };
  settle: { chain: { id: number; name: string }; escrow: Hex | null; status: "ready" | "not_deployed" | "simulated"; tx: TxRequest | null };
  record: {
    chain: { id: number; name: string };
    escrow: Hex | null;
    status: "ready" | "waiting_settlement" | "not_deployed";
    settlementNetwork: string;
    settlementTx: Hex;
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

export type AnyCard = CommitmentCard | PaymentCard | ComparisonCard | VerdictCard | SettleCard | SwapCardValues;

export type ToolAnswer<C = AnyCard> =
  /** state: signed tokens for the slots this call changed (state.ts); never shown to the model. */
  | ({ ok: true; card: C; commitmentId?: string; state?: Record<string, string> } & Record<string, unknown>)
  | { ok: false; error: string; message: string };

export type RunTool = (name: string, args: Record<string, unknown>) => Promise<ToolAnswer>;
