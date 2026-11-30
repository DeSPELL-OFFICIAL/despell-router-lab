/*
  The buyer's check, at the promised block N, of three kinds of route:

    sold    the route sold;
    seller  every other route the seller measured, the same calldata again: at the
            same block from the same address it gives exactly what it gave the
            seller, so the sold route is judged against the seller's own choices;
    buyer   the buyer's own quotes from the three vendors. The buyer does not trust
            the seller's list. They are taken when the offers are made, sealed with
            them, and only measured here: what counts against the seller is fixed
            before the fee is paid, so it does not matter when the buyer checks. A
            vendor's quote and block N are still some seconds apart, so these count
            only beyond a freshness allowance (FRESH_QUOTE_BAND_BPS).

  The judged shortfall is min(shortfall against seller routes, shortfall against
  all routes + allowance); then the 1-2 bps noise band. The TCA record keeps what
  was measured: the sold route against the best route of all three kinds.

  That answers "was it the best". The promise also says "at least promisedOut at
  block N", and that is answered on its own: the sold route's measured output
  against promisedOut (the same calldata at the same block gives what it gave the
  seller, so an honest promise is kept exactly). More than 2 bps short of it, or
  reverted, the promise is broken: a refund, however the route ranks.

  Fails closed:
  - the promise has expired: no comparison (the seller only promised until then);
  - the sold route cannot be measured, or the node no longer has block N: no comparison;
  - any route the node cannot measure now: no comparison (all of them were measured before the fee was paid, so a
    smaller comparison would be another answer). Each is asked for once more first;
  - a promise that was kept, with fewer than three routes that gave something, or none of the buyer's own: no comparison.
    Both are checked before the fee is paid too (tools.ts), so a sale that cannot be checked is not offered. A route
    that reverted or gave nothing is never counted. A broken promise needs no comparison: it is a refund however many
    routes there are, as long as one gave something (the record names the best).
*/

import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH, FRESH_QUOTE_BAND_BPS, NOISE_BAND_BPS, SIM_TAKER } from "./constants.ts";
import { compareRoutes, shortfallBps, verdictFor, type RouteVerdict } from "./compare.ts";
import type { BuyerQuotes, Commitment } from "./commitment.ts";
import { MIN_MEASURED_ROUTES, type MarketDeps } from "./seller.ts";
import { measureRoute, readBalance, type Measurement, type RouteLeg } from "./simulate.ts";
import { routeHash, tcaStructHash, tcaToJson, type TcaRecord, type TcaRecordJson } from "./tca.ts";
import { applyNoiseBand } from "./verdict.ts";
import { quoteVendors, type QuoteLeg, type QuoteResult, type RouteCandidate, type Vendor, type VendorFailure } from "./vendors.ts";
import type { Hex } from "viem";

export const SOLD_LABEL = "sold";

export type RouteSource = "sold" | "seller" | "buyer";

export type CheckRow = {
  readonly label: string;
  readonly sold: boolean;
  /** sold: the route sold; seller: a route the seller measured, run again; buyer: the buyer's own quote, taken with the offers. */
  readonly source: RouteSource;
  readonly vendor: Vendor;
  readonly name: string;
  readonly out: string | null;
  readonly diffBps: number | null;
  readonly verdict: RouteVerdict;
  readonly routeHash: Hex;
  readonly gasUsed: number | null;
  readonly revert: string | null;
};

/** Whether the sold route gave what was promised at block N. */
export type PromiseCheck = {
  /** Base units, as signed. */
  readonly promisedOut: string;
  /** What the sold route gave at block N; null when it reverted. */
  readonly measuredOut: string | null;
  /** 0 when it gave at least what was promised, else how many bps less (rounded up, so any shortfall is at least -1); null when it reverted. */
  readonly shortBps: number | null;
  /** Gave at least what was promised, or at most 2 bps less. */
  readonly kept: boolean;
  /** Kept only thanks to the 2 bps noise band. */
  readonly noiseBand: boolean;
};

export function checkPromise(promisedOut: bigint, sold: { readonly kind: "ok"; readonly out: bigint } | { readonly kind: "reverted" }): PromiseCheck {
  if (sold.kind === "reverted") return { promisedOut: promisedOut.toString(), measuredOut: null, shortBps: null, kept: false, noiseBand: false };
  const shortBps = shortfallBps(sold.out, promisedOut) ?? 0;
  const kept = shortBps >= -NOISE_BAND_BPS;
  return { promisedOut: promisedOut.toString(), measuredOut: sold.out.toString(), shortBps, kept, noiseBand: kept && shortBps < 0 };
}

/** Reads a PromiseCheck back from a signed comparison. False for anything else (a comparison made before it existed). */
export function isPromiseCheck(value: unknown): value is PromiseCheck {
  const p = value as PromiseCheck | null;
  return !!p && typeof p === "object" && typeof p.kept === "boolean" && typeof p.noiseBand === "boolean" && typeof p.promisedOut === "string" && (p.measuredOut === null || typeof p.measuredOut === "string") && (p.shortBps === null || typeof p.shortBps === "number");
}

export type BuyerCheck = {
  readonly commitmentId: string;
  readonly blockNumber: string;
  readonly toleranceBps: number;
  readonly rows: readonly CheckRow[];
  readonly best: { readonly label: string; readonly vendor: Vendor; readonly name: string; readonly routeHash: Hex; readonly out: string } | null;
  /** Was the promised output kept? The buyer refunds a broken promise whatever `sold` says. */
  readonly promise: PromiseCheck;
  /** Was it the best? */
  readonly sold: {
    /** The best-execution verdict (from judgedDiffBps, after the noise band). */
    readonly verdict: RouteVerdict;
    /** The sold route against the best of all routes, as measured (the TCA's diffBps). */
    readonly rawVerdict: RouteVerdict;
    readonly diffBps: number | null;
    /** Against the best of the seller's own routes only. */
    readonly sellerDiffBps: number | null;
    /** min(sellerDiffBps, diffBps + FRESH_QUOTE_BAND_BPS): the shortfall the verdict uses. */
    readonly judgedDiffBps: number | null;
    /** The freshness allowance changed the shortfall (a buyer quote beat every seller route). */
    readonly freshAllowance: boolean;
    readonly noiseBand: boolean;
  };
  readonly tca: TcaRecordJson | null;
  readonly tcaHash: Hex | null;
  readonly vendorFailures: readonly VendorFailure[];
  /** Unix seconds. */
  readonly checkedAt: number;
};

export type BuyerFailure =
  | "commitment_expired"
  | "no_vendor_quotes"
  | "not_enough_candidates"
  | "block_unavailable"
  | "simulation_unavailable"
  | "insufficient_balance"
  | "commitment_invalid";

/** What was measured when there was too little to compare: the page counts the same rows. */
export type Uncompared = { readonly blockNumber: string; readonly rows: readonly CheckRow[]; readonly promise: PromiseCheck };

export type BuyerResult = { readonly ok: true; readonly check: BuyerCheck } | { readonly ok: false; readonly error: BuyerFailure; readonly uncompared?: Uncompared };

/** Measures routes at block N, asking once more for those the node could not answer. */
async function measureAll(routes: readonly RouteCandidate[], sellAmount: bigint, block: bigint, deps: MarketDeps): Promise<Measurement[]> {
  const leg: RouteLeg = { from: SIM_TAKER, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount };
  const measure = deps.measure ?? ((l: RouteLeg, r: RouteCandidate, b: bigint | "latest") => measureRoute(deps.rpc, l, r, b));
  const first = await Promise.all(routes.map((route) => measure(leg, route, block)));
  return Promise.all(first.map((m, i) => (m.kind === "unavailable" && !m.blockUnavailable ? measure(leg, routes[i]!, block) : m)));
}

/** The buyer's quotes, asked for when the sellers are. Never throws: a failure is no quotes. */
export async function askBuyerQuotes(sellAmount: bigint, deps: MarketDeps): Promise<QuoteResult> {
  const leg: QuoteLeg = { chainId: BASE_CHAIN_ID, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount, taker: SIM_TAKER };
  try {
    return await (deps.quote ?? ((l, prefix) => quoteVendors(l, prefix, deps.vendorOptions)))(leg, "buyer");
  } catch {
    return { candidates: [], failures: [] };
  }
}

export type BuyerQuotesResult = { readonly ok: true; readonly quotes: BuyerQuotes } | { readonly ok: false; readonly error: "no_vendor_quotes" | "not_enough_candidates" | "block_unavailable" };

/**
  The quotes to seal with the offers: those that give something at block N (the check after paying needs every one of
  them). The others are named as failures. With none left there is no check, so there is nothing to sell.
*/
export async function sealBuyerQuotes(quoted: QuoteResult, sellAmount: bigint, block: bigint, deps: MarketDeps): Promise<BuyerQuotesResult> {
  if (quoted.candidates.length === 0) return { ok: false, error: "no_vendor_quotes" };
  const measurements = await measureAll(quoted.candidates, sellAmount, block, deps);
  if (measurements.some((m) => m.kind === "unavailable" && m.blockUnavailable)) return { ok: false, error: "block_unavailable" };
  const failures: VendorFailure[] = [...quoted.failures];
  const routes = quoted.candidates.flatMap((route, index) => {
    const m = measurements[index]!;
    if (m.kind !== "ok" || m.out === 0n) {
      const reason = m.kind === "unavailable" ? `simulation: ${m.reason}` : m.kind === "reverted" ? `reverted at block N: ${m.reason}` : "gave nothing at block N";
      failures.push({ vendor: route.vendor, reason: reason.slice(0, 80) });
      return [];
    }
    return [
      {
        label: route.label,
        vendor: route.vendor,
        name: route.name,
        to: route.to,
        data: route.data,
        value: route.value.toString(),
        ...(route.spender ? { spender: route.spender } : {}),
        routeHash: routeHash({ to: route.to, data: route.data, value: route.value }),
      },
    ];
  });
  if (routes.length === 0) return { ok: false, error: "not_enough_candidates" };
  return { ok: true, quotes: { sellAmount: sellAmount.toString(), routes, failures } };
}

export async function buyerCheck(commitment: Commitment, quotes: BuyerQuotes, deps: MarketDeps): Promise<BuyerResult> {
  const now = deps.now ?? Date.now;
  const expiresAt = Number(commitment.promise.expiresAt);
  if (Math.floor(now() / 1000) > expiresAt) return { ok: false, error: "commitment_expired" };
  const block = BigInt(commitment.promise.blockNumber);
  const sellAmount = BigInt(commitment.promise.sellAmount);
  const soldValue = BigInt(commitment.sold.value);
  // The sold route must still be the route the promise names.
  if (routeHash({ to: commitment.sold.to, data: commitment.sold.data, value: soldValue }) !== commitment.promise.routeHash.toLowerCase()) {
    return { ok: false, error: "commitment_invalid" };
  }

  // And the buyer's quotes must be for the amount the promise names, or they say nothing about it.
  if (quotes.sellAmount !== commitment.promise.sellAmount) return { ok: false, error: "commitment_invalid" };
  if (quotes.routes.length === 0) return { ok: false, error: "no_vendor_quotes" };

  const balance = await (deps.balance ?? ((b) => readBalance(deps.rpc, BASE_USDC.address, SIM_TAKER, b)))(block);
  if (!balance.ok) return { ok: false, error: balance.blockUnavailable ? "block_unavailable" : "simulation_unavailable" };
  if (balance.balance < sellAmount) return { ok: false, error: "insufficient_balance" };

  const soldRoute: RouteCandidate = {
    label: SOLD_LABEL,
    vendor: commitment.sold.vendor,
    name: commitment.sold.name,
    to: commitment.sold.to,
    data: commitment.sold.data,
    value: soldValue,
    ...(commitment.sold.spender ? { spender: commitment.sold.spender } : {}),
    quotedOut: null,
  };
  // The seller's other measured routes, exactly as committed (the sold one is already first).
  const sellerRoutes: RouteCandidate[] = commitment.candidates
    .filter((c) => c.routeHash !== commitment.sold.routeHash)
    .map((c) => ({ label: c.label, vendor: c.vendor, name: c.name, to: c.to, data: c.data, value: BigInt(c.value), ...(c.spender ? { spender: c.spender } : {}), quotedOut: null }));
  const buyerRoutes: RouteCandidate[] = quotes.routes.map((r) => ({ ...r, value: BigInt(r.value), quotedOut: null }));
  const routes = [soldRoute, ...sellerRoutes, ...buyerRoutes];
  const sourceOf = (index: number): RouteSource => (index === 0 ? "sold" : index <= sellerRoutes.length ? "seller" : "buyer");
  const measurements = await measureAll(routes, sellAmount, block, deps);
  if (measurements.some((m) => m.kind === "unavailable" && m.blockUnavailable)) return { ok: false, error: "block_unavailable" };
  const kept = routes.flatMap((route, index) => {
    const m = measurements[index]!;
    return m.kind === "unavailable" ? [] : [{ route, m, source: sourceOf(index) }];
  });
  if (kept.length < routes.length) return { ok: false, error: "simulation_unavailable" };
  const soldMeasured = kept[0]!.m;
  const promise = checkPromise(BigInt(commitment.promise.promisedOut), soldMeasured.kind === "ok" ? { kind: "ok", out: soldMeasured.out } : { kind: "reverted" });
  // A broken promise is a refund, however the route ranks, so it needs nothing to rank it against. A promise that was
  // kept does: enough routes that gave something, and one of the buyer's own (the seller's routes alone only show the
  // seller agreeing with itself).
  const gave = kept.filter((k) => k.m.kind === "ok" && k.m.out > 0n);
  const comparable = !promise.kept || (gave.length >= MIN_MEASURED_ROUTES && gave.some((k) => k.source === "buyer"));

  const toleranceBps = commitment.promise.toleranceBps;
  const comparison = compareRoutes(
    kept.map(({ m }) => (m.kind === "ok" ? { kind: "ok" as const, out: m.out } : { kind: "reverted" as const })),
    toleranceBps,
    0,
  );
  const hashes = kept.map(({ route }) => routeHash({ to: route.to, data: route.data, value: route.value }));
  const rows: CheckRow[] = kept.map(({ route, m, source }, index) => ({
    label: route.label,
    sold: index === 0,
    source,
    vendor: route.vendor,
    name: route.name,
    out: m.kind === "ok" ? m.out.toString() : null,
    diffBps: comparison.judgements[index]!.diffBps,
    verdict: comparison.judgements[index]!.verdict,
    routeHash: hashes[index]!,
    gasUsed: m.gasUsed,
    revert: m.kind === "reverted" ? m.reason : null,
  }));

  if (!comparable) return { ok: false, error: "not_enough_candidates", uncompared: { blockNumber: block.toString(), rows, promise } };

  const soldJudgement = comparison.judgements[0]!;
  // The sold route against the seller's own routes only: exact, the same calldata at the same block.
  const sellerOnly = kept.map((k, index) => ({ k, index })).filter(({ k }) => k.source !== "buyer");
  const sellerComparison = compareRoutes(
    sellerOnly.map(({ k }) => (k.m.kind === "ok" ? { kind: "ok" as const, out: k.m.out } : { kind: "reverted" as const })),
    toleranceBps,
    0,
  );
  const sellerDiffBps = sellerComparison.judgements[0]!.diffBps;
  let judgedDiffBps: number | null = null;
  if (soldJudgement.diffBps !== null && sellerDiffBps !== null) judgedDiffBps = Math.min(sellerDiffBps, Math.min(0, soldJudgement.diffBps + FRESH_QUOTE_BAND_BPS));
  else if (sellerDiffBps !== null) judgedDiffBps = sellerDiffBps;
  const judgedVerdict: RouteVerdict = soldJudgement.verdict === "reverted" ? "reverted" : judgedDiffBps === null ? "worse" : verdictFor(judgedDiffBps, toleranceBps);
  const band = applyNoiseBand({ verdict: judgedVerdict, diffBps: judgedDiffBps });
  let tca: TcaRecord | null = null;
  if (comparison.bestIndex !== null) {
    tca = {
      chainId: BigInt(commitment.promise.chainId),
      blockNumber: block,
      routeHash: hashes[0]!,
      bestRouteHash: hashes[comparison.bestIndex]!,
      routeOut: soldMeasured.kind === "ok" ? soldMeasured.out : 0n,
      bestOut: comparison.bestOut,
      // A reverted sold route received nothing: -10000 against the best.
      diffBps: soldJudgement.diffBps ?? -10_000,
    };
  }
  const bestRow = comparison.bestIndex === null ? null : rows[comparison.bestIndex]!;
  return {
    ok: true,
    check: {
      commitmentId: commitment.id,
      blockNumber: block.toString(),
      toleranceBps,
      rows,
      best: bestRow ? { label: bestRow.label, vendor: bestRow.vendor, name: bestRow.name, routeHash: bestRow.routeHash, out: comparison.bestOut.toString() } : null,
      promise,
      sold: {
        verdict: band.verdict,
        rawVerdict: soldJudgement.verdict,
        diffBps: soldJudgement.diffBps,
        sellerDiffBps,
        judgedDiffBps,
        freshAllowance: judgedDiffBps !== null && soldJudgement.diffBps !== null && judgedDiffBps !== soldJudgement.diffBps,
        noiseBand: band.noiseBand,
      },
      tca: tca ? tcaToJson(tca) : null,
      tcaHash: tca ? tcaStructHash(tca) : null,
      vendorFailures: quotes.failures,
      checkedAt: Math.floor(now() / 1000),
    },
  };
}

/**
  What the verdict is drawn from (verdict.ts verdictDraft): the judged verdict and shortfall when the promise was
  kept, and a refund ("worse") when it was not.
*/
export function soldJudgement(check: BuyerCheck): { readonly verdict: RouteVerdict; readonly diffBps: number | null } {
  if (!check.promise.kept) return { verdict: check.sold.verdict === "reverted" ? "reverted" : "worse", diffBps: check.sold.judgedDiffBps };
  return { verdict: check.sold.verdict, diffBps: check.sold.judgedDiffBps };
}

/**
  The route the swap card uses (the second choice made with the person on 2026-11-25):
  after a buy, the route bought; after a partial or a refund, the best other route the
  check measured (the seller's or the buyer's). Null if there is none.
*/
export function swapRouteFor(check: BuyerCheck, verdict: "buy" | "partial" | "refund"): { which: "bought" | "best_found"; row: CheckRow } | null {
  if (verdict === "buy") {
    const sold = check.rows.find((row) => row.sold);
    return sold && sold.out !== null ? { which: "bought", row: sold } : null;
  }
  const own = check.rows.filter((row) => !row.sold && row.out !== null && BigInt(row.out) > 0n);
  if (own.length === 0) return null;
  const best = own.reduce((a, b) => (BigInt(b.out!) > BigInt(a.out!) ? b : a));
  return { which: "best_found", row: best };
}
