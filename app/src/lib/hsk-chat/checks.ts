import { decodeFunctionData, erc20Abi, getAddress, hashTypedData, isAddress } from "viem";
import { toViemTypedData } from "./typed-data";
import type { ComparisonCard, ComparisonRow, Hex, OffersCard, PaymentCard, RowVerdict, SettleCard, SwapCardValues, TcaMessage, TypedData, Uncompared, VerdictCard, VerdictKind } from "./types";

/*
  The cards' own checks. A card trusts nothing the model said and checks
  each tool answer against the earlier answers it belongs to (same
  commitment, same block, same hashes). Any problem keeps its button off and
  is listed on the card. These run in the browser and in tests.
*/

export type Check = { ok: boolean; problems: string[] };

/** hsk/src/constants.ts: the buyer's own quotes, taken with the offers, count against the seller only beyond this many bps. */
export const FRESH_QUOTE_BAND_BPS = 10;

/** hsk/src/constants.ts: how far HSP's token amount for the order's price may be from the route fee, in bps either way. */
export const FEE_SLACK_BPS = 100;

/** An amount HSP may ask for: whole base units, within FEE_SLACK_BPS of the fee, both ends included. */
export function feeInRange(amountRaw: unknown, feeRaw: string): boolean {
  if (typeof amountRaw !== "string" || !/^\d{1,78}$/.test(amountRaw) || !/^\d{1,78}$/.test(feeRaw)) return false;
  const fee = BigInt(feeRaw);
  const apart = BigInt(amountRaw) - fee;
  return (apart < 0n ? -apart : apart) * 10_000n <= fee * BigInt(FEE_SLACK_BPS);
}

/** hsk/src/constants.ts: a shortfall of at most this many bps counts as none. */
export const NOISE_BAND_BPS = 2;

/** approve, transfer, transferFrom, increaseAllowance, permit (EIP-2612), permit (DAI): never a swap. */
const TOKEN_SELECTORS = new Set(["0x095ea7b3", "0xa9059cbb", "0x23b872dd", "0x39509351", "0xd505accf", "0x8fcbaf0c"]);

const BASE_CHAIN_ID = 8453;
export const BASE_USDC: Hex = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_WETH: Hex = "0x4200000000000000000000000000000000000006";

function sameAddress(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);
}

function digestOf(t: TypedData): Hex | null {
  try {
    return hashTypedData(toViemTypedData(t));
  } catch {
    return null;
  }
}

function done(problems: string[]): Check {
  return { ok: problems.length === 0, problems };
}

/** Ceil rule from the Tool API: any shortfall is at least -1 bps. */
export function diffBps(out: bigint, best: bigint): number {
  if (best <= 0n) return 0;
  if (out >= best) return 0;
  return -Number(((best - out) * 10_000n + best - 1n) / best);
}

/** The routers the tools let a vendor's route go to on Base (hsk/src/vendors.ts). Pinned: an answer cannot name its own. */
export const KNOWN_ROUTERS: Readonly<Record<string, readonly Hex[]>> = {
  "LI.FI": ["0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"],
  KyberSwap: ["0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"],
  OpenOcean: ["0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"],
  "Uniswap v3": ["0x2626664c2603336E57B271c5C0b26F421741e481"],
};

function knownRouter(vendor: unknown, address: unknown): boolean {
  return typeof vendor === "string" && Object.hasOwn(KNOWN_ROUTERS, vendor) && KNOWN_ROUTERS[vendor].some((known) => sameAddress(known, address));
}

const HASH = /^0x[0-9a-f]{64}$/i;

/** hsk/src/promise.ts, field for field. Pinned: a document that named its own fields could leave one out of its hash. */
export const PROMISE_DOMAIN = { name: "DeSpellRouterPromise", version: "1" };
export const PROMISE_FIELDS = [
  { name: "chainId", type: "uint256" },
  { name: "sellToken", type: "address" },
  { name: "buyToken", type: "address" },
  { name: "sellAmount", type: "uint256" },
  { name: "blockNumber", type: "uint256" },
  { name: "promisedOut", type: "uint256" },
  { name: "toleranceBps", type: "uint16" },
  { name: "expiresAt", type: "uint64" },
  { name: "seller", type: "address" },
  { name: "routeHash", type: "bytes32" },
];

/** The promise's digest over the pinned type and domain, whatever the answer says they are. */
function promiseDigest(doc: TypedData | undefined): Hex | null {
  return doc?.message ? digestOf({ domain: PROMISE_DOMAIN, types: { BestExecutionPromise: PROMISE_FIELDS }, primaryType: "BestExecutionPromise", message: doc.message }) : null;
}

/**
 * The offers before paying: who was picked, counted again. The sellers left (chosen or open) in order of id, and the
 * block hash modulo how many there are, must land on the chosen one, whose hash and terms are the card's own.
 */
export function checkOffers(card: OffersCard, nowMs: number): Check {
  const p: string[] = [];
  if (card.chain.id !== BASE_CHAIN_ID) p.push("Not on Base.");
  if (!sameAddress(card.sell.address, BASE_USDC) || card.sell.token !== "USDC") p.push("The sell token is not Base USDC.");
  if (!sameAddress(card.buy.address, BASE_WETH)) p.push("The buy token is not Base WETH.");
  if (card.expiresAt * 1000 <= nowMs) p.push("The promise expired.");
  const ids = card.offers.map((o) => o.sellerId);
  if (new Set(ids).size !== ids.length || new Set(card.offers.map((o) => o.name)).size !== ids.length) p.push("A seller is listed twice.");
  const left = card.offers.filter((o) => o.status === "chosen" || o.status === "open").sort((a, b) => (a.sellerId < b.sellerId ? -1 : 1));
  const chosen = left.filter((o) => o.status === "chosen");
  if (chosen.length !== 1) return done([...p, "The offers do not name one chosen seller."]);
  if (left.some((o) => !o.promiseHash || !HASH.test(o.promiseHash) || !Number.isInteger(o.toleranceBps))) p.push("An offer has no promise.");
  if (chosen[0].promiseHash !== card.promiseHash || chosen[0].toleranceBps !== card.toleranceBps) p.push("The chosen offer is not the card's promise.");
  const c = card.choice;
  const index = HASH.test(c.blockHash) ? Number(BigInt(c.blockHash) % BigInt(left.length)) : -1;
  if (c.of !== left.length || c.index !== index || left[index] !== chosen[0] || c.sellerId !== chosen[0].sellerId || c.name !== chosen[0].name) p.push("The pick does not follow from the block hash.");
  if (c.rule !== (left.length === 1 ? "only_one_left" : "block_hash")) p.push("The pick names another rule.");
  if (card.past.some((s) => left.some((o) => o.sellerId === s.sellerId))) p.push("A refunded seller is offered again.");
  return done(p);
}

export function checkPayment(card: PaymentCard, commitment: OffersCard | undefined): Check {
  const p: string[] = [];
  if (!commitment) return done(["No promise for this payment."]);
  if (card.commitmentId !== commitment.commitmentId) p.push("The payment is for another promise.");
  if (!sameAddress(card.router.address, commitment.router.address)) p.push("The payment names another router.");
  if (!isAddress(card.payTo)) p.push("The payment has no valid recipient.");
  if (card.mode.hsp === "live" && card.router.status !== "verified") p.push("The router's promise signature is not verified.");
  return done(p);
}

/** What the payer is asked to sign, checked before the wallet sees it. */
export function checkPaymentToSign(
  prep: { payTo: string; payer: string; amount: { raw: string }; typedData: TypedData; balanceSufficient: boolean | null },
  card: PaymentCard,
  commitment: OffersCard,
  account: string | undefined,
): Check {
  const p: string[] = [];
  if (!account || !sameAddress(prep.payer, account)) p.push(`This payment is for the wallet ${String(prep.payer).slice(0, 6)}…${String(prep.payer).slice(-4)}: switch to it.`);
  if (!sameAddress(prep.payTo, card.payTo)) p.push("The payment goes to another recipient.");
  // A live payment is in HSP's own token amount for the price; a simulated one is the fee itself.
  if (card.mode.hsp === "simulated" ? prep.amount.raw !== commitment.fee.raw : !feeInRange(prep.amount.raw, commitment.fee.raw)) {
    p.push(card.mode.hsp === "simulated" ? "The amount is not the route fee." : "The amount is more than 1% away from the route fee.");
  }
  if (!prep.balanceSufficient) p.push("The wallet holds less than the route fee there, or its balance could not be read.");
  const d = prep.typedData.domain;
  if (card.mode.hsp === "simulated") {
    // A simulated payment must not be signable as anything real: no chain, no contract.
    if (!String(d.name ?? "").includes("simulation") || "chainId" in d || "verifyingContract" in d) p.push("A simulated payment asks for a real signature.");
  } else {
    if (Number(d.chainId) !== card.settlement.chainId || !sameAddress(d.verifyingContract, card.settlement.token)) p.push("The payment signature is for another token or network.");
    const m = prep.typedData.message;
    if (!sameAddress(m.to, card.payTo) || String(m.value) !== prep.amount.raw || !sameAddress(m.from, account)) p.push("The payment authorization does not match the card.");
  }
  if (digestOf(prep.typedData) === null) p.push("The payment document is malformed.");
  return done(p);
}

/** The promised output of the opened promise; null unless it hashes to the one shown before paying. */
function promisedOut(card: Uncompared, commitment: OffersCard): string | null {
  const raw = card.promiseDoc?.message?.promisedOut;
  if (typeof raw !== "string" || !/^[1-9]\d{0,77}$/.test(raw)) return null;
  return promiseDigest(card.promiseDoc) === commitment.promiseHash ? raw : null;
}

/** The promise opened after payment: the one shown before paying (by its hash), for this swap, and for the route sold. */
function promiseProblems(card: Uncompared, commitment: OffersCard): string[] {
  const p: string[] = [];
  if (promiseDigest(card.promiseDoc) !== commitment.promiseHash || card.promiseHash !== commitment.promiseHash) return ["The promise is not the one shown before paying."];
  const m = card.promiseDoc.message;
  if (String(m.blockNumber) !== commitment.blockNumber) p.push("The promise names another block.");
  if (String(m.sellAmount) !== commitment.sell.raw) p.push("The promise names another amount.");
  if (String(m.chainId) !== String(commitment.chain.id)) p.push("The promise names another chain.");
  if (!sameAddress(m.sellToken, commitment.sell.address) || !sameAddress(m.buyToken, commitment.buy.address)) p.push("The promise names other tokens.");
  if (Number(m.toleranceBps) !== commitment.toleranceBps) p.push("The promise names another tolerance.");
  if (String(m.expiresAt) !== String(commitment.expiresAt)) p.push("The promise names another expiry.");
  if (!sameAddress(m.seller, commitment.router.address)) p.push("The promise names another router.");
  if (card.seller?.id !== commitment.choice.sellerId) p.push("The promise is another seller's.");
  return p;
}

/**
 * Was the promised output kept, counted from the signed promise and the sold route's own row, not from what the answer
 * says about it. Null when there is nothing to count from: no promised amount, one that is not the hashed promise's, or
 * no sold row.
 */
export function promiseResult(card: Uncompared, commitment: OffersCard): { kept: boolean; shortBps: number | null; noiseBand: boolean } | null {
  const raw = promisedOut(card, commitment);
  if (raw === null) return null;
  const sold = card.rows.find((r) => r.sold);
  if (!sold) return null;
  if (!sold.out || sold.verdict === "reverted") return { kept: false, shortBps: null, noiseBand: false };
  const shortBps = diffBps(BigInt(sold.out.raw), BigInt(raw));
  const kept = shortBps >= -NOISE_BAND_BPS;
  return { kept, shortBps, noiseBand: kept && shortBps < 0 };
}

/**
 * Where the sold route ranks, counted from the rows and the hashed promise's tolerance (hsk/src/buyer.ts): against the
 * seller's own routes exactly, against the buyer's own quotes beyond FRESH_QUOTE_BAND_BPS, and a shortfall inside
 * NOISE_BAND_BPS is best. Null when the rows do not say who measured
 * them, or none of the buyer's own routes gave anything.
 */
export function rankResult(card: ComparisonCard, commitment: OffersCard): { verdict: RowVerdict; sellerDiffBps: number | null; judgedDiffBps: number | null; noiseBand: boolean } | null {
  const sold = card.rows.filter((r) => r.sold || r.source === "sold");
  if (sold.length !== 1 || !sold[0].sold || sold[0].source !== "sold") return null;
  if (!card.rows.every((r) => r.source === "sold" || r.source === "seller" || r.source === "buyer")) return null;
  const ok = (r: ComparisonRow) => Boolean(r.out) && r.verdict !== "reverted";
  if (!ok(sold[0])) return { verdict: "reverted", sellerDiffBps: null, judgedDiffBps: null, noiseBand: false };
  const bestOf = (rows: ComparisonRow[]) => rows.filter(ok).reduce((m, r) => (BigInt(r.out!.raw) > m ? BigInt(r.out!.raw) : m), 0n);
  const out = BigInt(sold[0].out!.raw);
  if (out <= 0n) return { verdict: "worse", sellerDiffBps: null, judgedDiffBps: null, noiseBand: false };
  // The tolerance is the hashed promise's own, not a number drawn beside it.
  const tolerance = promiseDigest(card.promiseDoc) === commitment.promiseHash ? Number(card.promiseDoc.message.toleranceBps) : NaN;
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 10_000) return null;
  // Without one route the buyer measured itself, the seller's routes would only be compared with each other.
  if (!card.rows.some((r) => r.source === "buyer" && ok(r) && BigInt(r.out!.raw) > 0n)) return null;
  const sellerDiffBps = diffBps(out, bestOf(card.rows.filter((r) => r.source !== "buyer")));
  const judgedDiffBps = Math.min(sellerDiffBps, Math.min(0, diffBps(out, bestOf(card.rows)) + FRESH_QUOTE_BAND_BPS));
  const noiseBand = judgedDiffBps < 0 && judgedDiffBps >= -NOISE_BAND_BPS;
  const verdict = judgedDiffBps === 0 || noiseBand ? "best" : judgedDiffBps >= -tolerance ? "within_tolerance" : "worse";
  return { verdict, sellerDiffBps, judgedDiffBps, noiseBand };
}

/** A row counts only when its route gave something. */
const gave = (r: ComparisonRow) => Boolean(r.out) && r.verdict !== "reverted" && BigInt(r.out!.raw) > 0n;
const MIN_ROWS = 3;

/** Enough to compare a kept promise with: three routes that gave something, one of them the buyer's own. */
function comparable(rows: ComparisonRow[]): boolean {
  const counted = rows.filter(gave);
  return counted.length >= MIN_ROWS && counted.some((r) => r.source === "buyer");
}

/** The comparison and the "cannot be compared" answer alike: the opened promise, the sold route, and whether the promise was kept as the answer says. */
function openedProblems(card: Uncompared, commitment: OffersCard): string[] {
  const p = promiseProblems(card, commitment);
  if (card.blockNumber !== commitment.blockNumber) p.push("Not compared at the promise's block.");
  const sold = card.rows.find((r) => r.sold);
  if (!sold) p.push("The sold route is missing.");
  else if (sold.routeHash.toLowerCase() !== String(card.promiseDoc?.message?.routeHash).toLowerCase() || card.route?.routeHash.toLowerCase() !== sold.routeHash.toLowerCase()) p.push("The sold route is not the promised route.");
  if (sold && !knownRouter(sold.vendor, card.route?.to)) p.push("The sold route goes to a contract not known for it.");
  if (sold && card.seller?.source !== sold.vendor) p.push("The route is not from the seller's source.");
  const counted = promiseResult(card, commitment);
  const said = card.promise;
  if (!counted) p.push("The promised output cannot be checked.");
  if (!said) p.push("The comparison does not say whether the promise was kept.");
  else if (
    counted &&
    (said.kept !== counted.kept ||
      said.shortBps !== counted.shortBps ||
      said.noiseBand !== counted.noiseBand ||
      said.promised?.raw !== promisedOut(card, commitment) ||
      (said.measured?.raw ?? null) !== (counted.shortBps === null ? null : sold!.out!.raw))
  ) {
    p.push("The promise result does not match the rows.");
  }
  return p;
}

export function checkComparison(card: ComparisonCard, commitment: OffersCard | undefined): Check {
  const p: string[] = [];
  if (!commitment) return done(["No promise for this comparison."]);
  if (card.chain.id !== commitment.chain.id) p.push("Compared on another chain.");
  p.push(...openedProblems(card, commitment));
  if (card.toleranceBps !== commitment.toleranceBps) p.push("The comparison uses another tolerance than the promise.");
  const sold = card.rows.find((r) => r.sold);
  const measured = card.rows.filter(gave);
  const bestOut = measured.reduce((m, r) => (BigInt(r.out!.raw) > m ? BigInt(r.out!.raw) : m), 0n);
  // A broken promise is a refund however the route ranks, so it needs nothing to rank it against.
  if (promiseResult(card, commitment)?.kept !== false) {
    if (measured.length < MIN_ROWS) p.push("Fewer than three routes gave something.");
    const rank = rankResult(card, commitment);
    if (!rank) p.push("The sold route's rank cannot be counted from the rows.");
    else {
      if (card.sold.verdict !== rank.verdict || card.sold.noiseBand !== rank.noiseBand) p.push("The sold route's rank does not follow from the rows.");
      if (card.sold.judgedDiffBps !== rank.judgedDiffBps || card.sold.sellerDiffBps !== rank.sellerDiffBps) p.push("The judged shortfall does not add up from the rows.");
    }
  }
  // Where no route gave anything there is no best one and no record to sign; anywhere else there are both.
  if (!card.best || !card.tca) {
    if (card.best || card.tca || measured.length > 0) p.push("The best route or the TCA record is missing.");
    return done(p);
  }
  if (measured.length === 0 || card.best.out.raw !== bestOut.toString()) p.push("The best route is not the highest output.");
  if (sold?.out) {
    const d = diffBps(BigInt(sold.out.raw), bestOut);
    if (d !== card.sold.diffBps || sold.diffBps !== d) p.push("The sold route's difference does not add up.");
  }
  const t = card.tca.message;
  // A sold route that reverted received nothing: 0 out, -10000 bps in the record.
  const reverted = sold?.verdict === "reverted" && !sold.out;
  if (t.blockNumber !== card.blockNumber || String(t.chainId) !== String(card.chain.id)) p.push("The TCA record names another block.");
  if (sold && (t.routeHash.toLowerCase() !== sold.routeHash.toLowerCase() || t.routeOut !== (reverted ? "0" : sold.out?.raw))) p.push("The TCA record is not the sold route.");
  if (t.bestRouteHash.toLowerCase() !== card.best.routeHash.toLowerCase() || t.bestOut !== card.best.out.raw) p.push("The TCA record is not the best route.");
  if (t.diffBps !== (reverted ? -10_000 : card.sold.diffBps)) p.push("The TCA record's difference does not match.");
  return done(p);
}

/** A paid sale the tools say cannot be compared: counted the same way, so it is not a verdict held back. */
export function checkUncompared(card: Uncompared, commitment: OffersCard | undefined): Check {
  if (!commitment) return done(["No promise for this comparison."]);
  const p = openedProblems(card, commitment);
  if (promiseResult(card, commitment)?.kept === false) p.push("The promise was broken, but no refund was made.");
  else if (comparable(card.rows)) p.push("There was enough to compare, but no verdict was made.");
  return done(p);
}

const TCA_FIELDS = ["chainId", "blockNumber", "routeHash", "bestRouteHash", "routeOut", "bestOut", "diffBps"] as const;

/** Field by field: the same record can come back from the signed state with its keys in another order. */
function sameTca(a: TcaMessage, b: TcaMessage): boolean {
  return TCA_FIELDS.every((f) => String(a[f]).toLowerCase() === String(b[f]).toLowerCase());
}

/** Counted, never taken from the answer: a broken promise is a refund whatever the route's rank, and what cannot be counted is never a sale. */
export function expectedVerdict(cmp: ComparisonCard, commitment: OffersCard): VerdictKind {
  if (!promiseResult(cmp, commitment)?.kept) return "refund";
  const rank = rankResult(cmp, commitment)?.verdict;
  return rank === "best" ? "buy" : rank === "within_tolerance" ? "partial" : "refund";
}

export function expectedShare(kind: VerdictKind, diff: number | null): number {
  if (kind === "buy") return 10_000;
  if (kind === "refund" || diff === null) return 0;
  return Math.min(9_999, Math.max(1, Math.trunc(10_000 + diff * 200)));
}

const KIND_CODE: Record<VerdictKind, number> = { buy: 0, partial: 1, refund: 2 };

/** `paidRaw`: the amount the payment card had signed, confirmed and paid. A simulated payment is the fee itself. */
export function checkVerdict(card: VerdictCard, commitment: OffersCard | undefined, comparison: ComparisonCard | undefined, payment: PaymentCard | undefined, paidRaw?: string): Check {
  const p: string[] = [];
  if (!commitment) return done(["No promise for this verdict."]);
  if (!payment) return done(["No payment for this verdict."]);
  // The verdict settles the escrow order this payment opened, on the escrow it paid into.
  const vm = card.typedData.message;
  if (String(vm.orderId).toLowerCase() !== payment.orderId.toLowerCase()) p.push("The verdict names another escrow order.");
  if (!sameAddress(vm.escrow, payment.payTo)) p.push("The verdict names another escrow.");
  if (String(vm.settlementChainId) !== String(payment.settlement.chainId)) p.push("The verdict names another settlement network.");
  const cmp = comparison ?? card.comparison;
  const cmpCheck = checkComparison(cmp, commitment);
  p.push(...cmpCheck.problems);
  if (comparison && !(comparison.tca && card.comparison.tca && sameTca(comparison.tca.message, card.comparison.tca.message))) p.push("The verdict used another comparison.");
  const kind = expectedVerdict(cmp, commitment);
  if (card.promiseKept !== promiseResult(cmp, commitment)?.kept) p.push("The verdict says otherwise about the promise.");
  if (card.verdict !== kind) p.push(`The comparison says ${kind}, the verdict says ${card.verdict}.`);
  const share = expectedShare(kind, rankResult(cmp, commitment)?.judgedDiffBps ?? null);
  if (card.sellerShareBps !== share) p.push("The seller's share does not follow the rule.");
  const paid = payment.mode.hsp === "simulated" ? commitment.fee.raw : paidRaw;
  if (!feeInRange(paid, commitment.fee.raw)) p.push("The amount that was paid is not known.");
  // The escrow rounds the seller's share down and returns the rest (hsk/src/verdict.ts).
  else {
    const sellerRaw = (BigInt(paid!) * BigInt(share)) / 10_000n;
    if (card.seller.raw !== sellerRaw.toString() || card.buyer.raw !== (BigInt(paid!) - sellerRaw).toString()) p.push("The split is not the paid amount's.");
  }
  const t = card.typedData;
  const m = t.message;
  if (t.primaryType !== "Verdict" || t.domain.name !== "DeSpellBestExecution") p.push("The document to sign is not a verdict.");
  if (String(m.promiseHash).toLowerCase() !== commitment.promiseHash.toLowerCase()) p.push("The verdict names another promise.");
  if (Number(m.kind) !== KIND_CODE[kind] || Number(m.sellerShareBps) !== share) p.push("The document to sign says something else than the card.");
  if (!sameAddress(m.buyer, card.signer)) p.push("The verdict names another buyer.");
  const tca = m.tca as Record<string, unknown> | undefined;
  const want = cmp.tca?.message;
  if (
    !tca ||
    !want ||
    String(tca.blockNumber) !== want.blockNumber ||
    String(tca.routeOut) !== want.routeOut ||
    String(tca.bestOut) !== want.bestOut ||
    Number(tca.diffBps) !== want.diffBps ||
    String(tca.routeHash).toLowerCase() !== want.routeHash.toLowerCase() ||
    String(tca.bestRouteHash).toLowerCase() !== want.bestRouteHash.toLowerCase()
  ) {
    p.push("The TCA record in the verdict is not the comparison's.");
  }
  if (digestOf(t) !== card.digest) p.push("The verdict digest does not match.");
  return done(p);
}

/**
 * The settlement transaction the settlement card offers to send: the escrow this order was paid into, on the network
 * the payment and the signed verdict name, no value, from the verdict's buyer, and carrying exactly that verdict.
 * `signature`: the buyer's, read from the call itself.
 */
export function checkSettleTx(card: SettleCard, verdict: VerdictCard | undefined, payment: PaymentCard | undefined, account: string | undefined): { check: Check; signature: Hex | null } {
  const p: string[] = [];
  const s = card.settle;
  let signature: Hex | null = null;
  if (!verdict || !payment) return { check: done(["No verdict and payment for this settlement."]), signature };
  if (s.status !== "ready" || !s.tx) return { check: done(["The settlement is not ready to send."]), signature };
  const m = verdict.typedData.message;
  if (String(s.chain.id) !== String(m.settlementChainId) || s.chain.id !== payment.settlement.chainId) p.push("The settlement is on another network than the payment.");
  if (!sameAddress(s.tx.to, m.escrow) || !sameAddress(s.tx.to, payment.payTo) || !sameAddress(s.escrow, s.tx.to)) p.push("The settlement does not go to the escrow that was paid.");
  if (s.tx.value !== "0") p.push("The settlement sends value.");
  if (!account || !sameAddress(account, verdict.signer)) p.push("The settlement must be sent from the wallet that signed the verdict.");
  try {
    const [v, sig] = decodeFunctionData({ abi: SETTLE_ABI, data: s.tx.data }).args;
    if (!sameVerdict(v, m)) p.push("The settlement carries another verdict than the one you signed.");
    signature = sig;
  } catch {
    p.push("The settlement transaction cannot be read.");
  }
  return { check: done(p), signature };
}

/** The tools' second answer, given the settlement's transaction: the same sale, and a record of that transaction only. */
export function checkSettled(first: SettleCard, next: SettleCard | undefined, settlementTx: Hex): Check {
  const p: string[] = [];
  if (next?.kind !== "settle_and_record" || next.commitmentId !== first.commitmentId || !sameAddress(next.signer?.address, first.signer.address)) return done(["The answer is for another sale."]);
  const same = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
  // An answer made while the network could not be read brings no call: it names no other one.
  const named = Boolean(next.settle?.tx) || next.record?.status === "ready";
  if (named && (!same(next.settle?.tx?.to, first.settle.tx?.to) || !same(next.settle?.tx?.data, first.settle.tx?.data))) p.push("The answer names another settlement than the one sent.");
  if (next.record?.status === "ready" && !same(next.record.settlementTx, settlementTx)) p.push("The record names another settlement than the one sent.");
  return done(p);
}

/** The tools' answer when asked again for a settlement that could not be read: the same sale, verdict, escrow and order. */
export function checkReasked(first: SettleCard, next: SettleCard | undefined, verdict: VerdictCard | undefined, payment: PaymentCard | undefined, account: string | undefined): Check {
  if (next?.kind !== "settle_and_record" || next.commitmentId !== first.commitmentId || !sameAddress(next.signer?.address, first.signer.address)) return done(["The answer is for another sale."]);
  const p = [...checkSettle(next, verdict).problems];
  if (next.verdict !== first.verdict || next.verdict !== verdict?.verdict) p.push("The answer names another verdict.");
  if (next.settle?.chain?.id !== first.settle.chain.id || !sameAddress(next.settle?.escrow, first.settle.escrow) || !sameAddress(next.settle?.escrow, payment?.payTo)) p.push("The answer names another escrow or network.");
  // A call that came with it carries the signed verdict, its order included, field by field.
  if (next.settle?.tx) p.push(...checkSettleTx(next, verdict, payment, account).check.problems);
  return done(p);
}

export function checkSettle(card: SettleCard, verdict: VerdictCard | undefined): Check {
  const p: string[] = [];
  if (!verdict) return done(["No verdict for this settlement."]);
  if (!card.signer.verified || !sameAddress(card.signer.address, verdict.signer)) p.push("The verdict signature was not verified for the payer.");
  if (card.record.chain.id !== 177) p.push("The record is not on HashKey Chain.");
  return done(p);
}

export function checkSwap(card: SwapCardValues, commitment: OffersCard | undefined, account: string | undefined, comparison?: ComparisonCard): Check {
  const p: string[] = [];
  if (!commitment) return done(["No promise for this swap."]);
  if (card.stub) p.push("Stand-in tool: nothing was simulated, so there is nothing to sign.");
  if (card.chain.id !== BASE_CHAIN_ID) p.push("Not on Base.");
  if (!account || !sameAddress(card.account, account)) p.push("The swap is for another wallet.");
  if (card.sends.raw !== commitment.sell.raw || card.sends.token !== "USDC") p.push("The swap spends another amount.");
  // Exactly two steps in order: approve this swap's amount to a spender, then the swap sent to that same spender.
  const [approve, swap, ...extra] = card.steps;
  if (!approve || approve.kind !== "approve" || !swap || swap.kind !== "swap" || extra.length > 0) {
    p.push("The swap is not exactly an approval and a swap.");
  } else {
    if (approve.tx.value !== "0" || swap.tx.value !== "0") p.push("A step sends ETH.");
    if (!sameAddress(approve.tx.to, BASE_USDC)) p.push("The approval is not for Base USDC.");
    try {
      const d = decodeFunctionData({ abi: erc20Abi, data: approve.tx.data });
      if (d.functionName !== "approve" || !sameAddress(d.args[0], approve.spender) || d.args[1] !== BigInt(card.sends.raw) || approve.amount !== card.sends.raw) {
        p.push("The approval is not exactly this swap's amount for the named spender.");
      }
    } catch {
      p.push("The approval cannot be read.");
    }
    if (!sameAddress(swap.tx.to, approve.spender)) p.push("The swap does not go to the approved spender.");
    if (card.which === "bought" && !sameAddress(swap.tx.to, comparison?.route?.to)) p.push("The swap does not go to the route the seller promised.");
    if (!knownRouter(card.route.vendor, swap.tx.to)) p.push("The swap goes to a contract not known for its route.");
    if (sameAddress(swap.tx.to, BASE_USDC) || sameAddress(swap.tx.to, BASE_WETH)) p.push("The swap calls a token contract.");
    if (TOKEN_SELECTORS.has(swap.tx.data.slice(0, 10).toLowerCase())) p.push("The swap step is a token approval or transfer.");
  }
  if (card.simulation.status !== "passed" || !card.receives) p.push("The swap did not pass its simulation.");
  return done(p);
}

const TCA_COMPONENTS = [
  { name: "chainId", type: "uint256" },
  { name: "blockNumber", type: "uint256" },
  { name: "routeHash", type: "bytes32" },
  { name: "bestRouteHash", type: "bytes32" },
  { name: "routeOut", type: "uint256" },
  { name: "bestOut", type: "uint256" },
  { name: "diffBps", type: "int32" },
] as const;

const VERDICT_INPUT = {
  name: "verdict",
  type: "tuple",
  components: [
    { name: "orderId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "promiseHash", type: "bytes32" },
    { name: "settlementChainId", type: "uint256" },
    { name: "escrow", type: "address" },
    { name: "kind", type: "uint8" },
    { name: "sellerShareBps", type: "uint16" },
    { name: "tca", type: "tuple", components: TCA_COMPONENTS },
  ],
} as const;

/** BestExecutionEscrow.settle (hsk/src/escrow.ts): splits the fee as the signed verdict says. */
export const SETTLE_ABI = [{ type: "function", name: "settle", stateMutability: "nonpayable", inputs: [VERDICT_INPUT, { name: "buyerSignature", type: "bytes" }], outputs: [] }] as const;

/** BestExecutionEscrow.record (hsk/src/escrow.ts): writes the verdict and its TCA record on HashKey Chain, moves nothing. */
export const RECORD_ABI = [
  {
    type: "function",
    name: "record",
    stateMutability: "nonpayable",
    inputs: [
      VERDICT_INPUT,
      { name: "buyerSignature", type: "bytes" },
      { name: "settlementNetwork", type: "string" },
      { name: "settlementTx", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;

type CalledVerdict = { orderId: Hex; buyer: Hex; promiseHash: Hex; settlementChainId: bigint; escrow: Hex; kind: number; sellerShareBps: number; tca: Record<(typeof TCA_FIELDS)[number], unknown> };

/** The verdict in a call is the signed one, field by field. */
function sameVerdict(v: CalledVerdict, m: Record<string, unknown>): boolean {
  const t = m.tca as Record<string, unknown>;
  return (
    String(v.orderId).toLowerCase() === String(m.orderId).toLowerCase() &&
    sameAddress(v.buyer, m.buyer) &&
    String(v.promiseHash).toLowerCase() === String(m.promiseHash).toLowerCase() &&
    String(v.settlementChainId) === String(m.settlementChainId) &&
    sameAddress(v.escrow, m.escrow) &&
    Number(v.kind) === Number(m.kind) &&
    Number(v.sellerShareBps) === Number(m.sellerShareBps) &&
    TCA_FIELDS.every((f) => String(v.tca[f]).toLowerCase() === String(t[f]).toLowerCase())
  );
}

export const HASHKEY_CHAIN_ID = 177;

/**
 * The record contract on HashKey Chain the card will send to (BestExecutionEscrow, hsk/README.md). Pinned here, not
 * taken from the tool's answer, so an answer cannot point the person's wallet at another contract. A redeploy sets
 * NEXT_PUBLIC_HSK_177_ESCROW (public, read at build time).
 */
export const HSK_177_RECORD_ESCROW: Hex = (() => {
  const v = process.env.NEXT_PUBLIC_HSK_177_ESCROW?.trim();
  return v && isAddress(v) ? (getAddress(v) as Hex) : "0x321dB6a8b9eB320c761a8f801FE4757e60f2484A";
})();

/**
 * The record transaction the settlement card offers to send: on HashKey Chain, to the record escrow, no value, from the
 * verdict's buyer, and carrying exactly the verdict the person signed and the settlement the card shows.
 */
export function checkRecord(card: SettleCard, verdict: VerdictCard | undefined, account: string | undefined): Check {
  const p: string[] = [];
  const r = card.record;
  if (!verdict) return done(["No verdict for this record."]);
  if (r.status !== "ready" || !r.tx) return done(["The record is not ready to send."]);
  if (r.chain.id !== HASHKEY_CHAIN_ID) p.push("The record is not on HashKey Chain.");
  if (!sameAddress(r.tx.to, HSK_177_RECORD_ESCROW) || (r.escrow && !sameAddress(r.escrow, HSK_177_RECORD_ESCROW))) p.push("The record does not go to the known record contract.");
  if (r.tx.value !== "0") p.push("The record sends value.");
  if (!account || !sameAddress(account, verdict.signer)) p.push("The record must be sent from the wallet that signed the verdict.");
  try {
    const d = decodeFunctionData({ abi: RECORD_ABI, data: r.tx.data });
    const [v, , network, settlementTx] = d.args;
    const m = verdict.typedData.message;
    if (!sameVerdict(v, m)) p.push("The record carries another verdict than the one you signed.");
    if (network !== r.settlementNetwork || String(settlementTx).toLowerCase() !== String(r.settlementTx).toLowerCase()) p.push("The record names another settlement.");
  } catch {
    p.push("The record transaction cannot be read.");
  }
  return done(p);
}