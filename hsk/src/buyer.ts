/*
  The buyer's check, at the promised block N, of three kinds of route:

    sold    the route sold;
    seller  every other route the seller measured, the same calldata again: at the
            same block from the same address it gives exactly what it gave the
            seller, so the sold route is judged against the seller's own choices;
    buyer   the buyer's own quotes from the three vendors, fetched now. The buyer
            does not trust the seller's list; but these quotes are built on pool
            state after block N, so at block N they can beat every route that
            existed then. They count against the seller only beyond a freshness
            allowance (FRESH_QUOTE_BAND_BPS).

  The judged shortfall is min(shortfall against seller routes, shortfall against
  all routes + allowance); then the 1-2 bps noise band. The TCA record keeps what
  was measured: the sold route against the best route of all three kinds.

  Fails closed:
  - the promise has expired: no comparison (the seller only promised until then);
  - the sold route cannot be measured, or the node no longer has block N: no comparison;
  - fewer than three routes measured in total, or none of the buyer's own: no comparison.
  A buyer route the node could not simulate for another reason is left out and
  listed with the vendor failures (leaving one out can only help the seller).
*/

import { BASE_USDC, BASE_WETH, FRESH_QUOTE_BAND_BPS, SIM_TAKER } from "./constants.ts";
import { compareRoutes, verdictFor, type RouteVerdict } from "./compare.ts";
import type { Commitment } from "./commitment.ts";
import { MIN_MEASURED_ROUTES, type MarketDeps } from "./seller.ts";
import { measureRoute, readBalance, type Measurement, type RouteLeg } from "./simulate.ts";
import { routeHash, tcaStructHash, tcaToJson, type TcaRecord, type TcaRecordJson } from "./tca.ts";
import { applyNoiseBand } from "./verdict.ts";
import { quoteVendors, type QuoteLeg, type RouteCandidate, type Vendor, type VendorFailure } from "./vendors.ts";
import type { Hex } from "viem";

export const SOLD_LABEL = "sold";

export type RouteSource = "sold" | "seller" | "buyer";

export type CheckRow = {
  readonly label: string;
  readonly sold: boolean;
  /** sold: the route sold; seller: a route the seller measured, run again; buyer: the buyer's own fresh quote. */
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

export type BuyerCheck = {
  readonly commitmentId: string;
  readonly blockNumber: string;
  readonly toleranceBps: number;
  readonly rows: readonly CheckRow[];
  readonly best: { readonly label: string; readonly vendor: Vendor; readonly name: string; readonly routeHash: Hex; readonly out: string } | null;
  readonly sold: {
    /** The verdict the buyer acts on (from judgedDiffBps, after the noise band). */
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

export type BuyerResult = { readonly ok: true; readonly check: BuyerCheck } | { readonly ok: false; readonly error: BuyerFailure };

export async function buyerCheck(commitment: Commitment, deps: MarketDeps): Promise<BuyerResult> {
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

  const leg: QuoteLeg = { chainId: Number(commitment.promise.chainId), sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount, taker: SIM_TAKER };
  const quoted = await (deps.quote ?? ((l, prefix) => quoteVendors(l, prefix, deps.vendorOptions)))(leg, "buyer");
  if (quoted.candidates.length === 0) return { ok: false, error: "no_vendor_quotes" };
  if (Math.floor(now() / 1000) > expiresAt) return { ok: false, error: "commitment_expired" };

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
  const routes = [soldRoute, ...sellerRoutes, ...quoted.candidates];
  const sourceOf = (index: number): RouteSource => (index === 0 ? "sold" : index <= sellerRoutes.length ? "seller" : "buyer");
  const simLeg: RouteLeg = { from: SIM_TAKER, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount };
  const measurements: Measurement[] = await Promise.all(routes.map((route) => (deps.measure ?? ((l, r, b) => measureRoute(deps.rpc, l, r, b)))(simLeg, route, block)));
  if (measurements.some((m) => m.kind === "unavailable" && m.blockUnavailable)) return { ok: false, error: "block_unavailable" };
  if (measurements[0]!.kind === "unavailable") return { ok: false, error: "simulation_unavailable" };

  const failures: VendorFailure[] = [...quoted.failures];
  const kept = routes.flatMap((route, index) => {
    const m = measurements[index]!;
    if (m.kind === "unavailable") {
      failures.push({ vendor: route.vendor, reason: `simulation: ${m.reason.slice(0, 60)}` });
      return [];
    }
    return [{ route, m, source: sourceOf(index) }];
  });
  if (kept.length < MIN_MEASURED_ROUTES) return { ok: false, error: "not_enough_candidates" };
  // The buyer's independent check needs at least one of its own routes: the seller's routes alone only show the
  // seller agreeing with itself.
  if (!kept.some((k) => k.source === "buyer")) return { ok: false, error: "not_enough_candidates" };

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
    const soldMeasure = kept[0]!.m;
    tca = {
      chainId: BigInt(commitment.promise.chainId),
      blockNumber: block,
      routeHash: hashes[0]!,
      bestRouteHash: hashes[comparison.bestIndex]!,
      routeOut: soldMeasure.kind === "ok" ? soldMeasure.out : 0n,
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
      vendorFailures: failures,
      checkedAt: Math.floor(now() / 1000),
    },
  };
}

/** What the verdict is drawn from: the judged verdict and shortfall (verdict.ts verdictDraft). */
export function soldJudgement(check: BuyerCheck): { readonly verdict: RouteVerdict; readonly diffBps: number | null } {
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
  const own = check.rows.filter((row) => !row.sold && row.out !== null);
  if (own.length === 0) return null;
  const best = own.reduce((a, b) => (BigInt(b.out!) > BigInt(a.out!) ? b : a));
  return { which: "best_found", row: best };
}
