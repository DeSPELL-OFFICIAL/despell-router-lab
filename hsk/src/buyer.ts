/*
  The buyer's check. The buyer does not trust the seller's ranking: it fetches
  its own quotes from the three vendors and measures them with the sold route at
  the promised block N.

  Fails closed:
  - the promise has expired: no comparison (the seller only promised until then);
  - the sold route cannot be measured, or the node no longer has block N: no comparison;
  - fewer than three routes measured in total: no comparison.
  A buyer route the node could not simulate for another reason is left out and
  listed with the vendor failures (leaving one out can only help the seller).
*/

import { BASE_USDC, BASE_WETH, SIM_TAKER } from "./constants.ts";
import { compareRoutes, type RouteVerdict } from "./compare.ts";
import type { Commitment } from "./commitment.ts";
import { MIN_MEASURED_ROUTES, type MarketDeps } from "./seller.ts";
import { measureRoute, readBalance, type Measurement, type RouteLeg } from "./simulate.ts";
import { routeHash, tcaStructHash, tcaToJson, type TcaRecord, type TcaRecordJson } from "./tca.ts";
import { applyNoiseBand } from "./verdict.ts";
import { quoteVendors, type QuoteLeg, type RouteCandidate, type Vendor, type VendorFailure } from "./vendors.ts";
import type { Hex } from "viem";

export const SOLD_LABEL = "sold";

export type CheckRow = {
  readonly label: string;
  readonly sold: boolean;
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
  readonly sold: { readonly verdict: RouteVerdict; readonly rawVerdict: RouteVerdict; readonly diffBps: number | null; readonly noiseBand: boolean };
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
  const routes = [soldRoute, ...quoted.candidates];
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
    return [{ route, m }];
  });
  if (kept.length < MIN_MEASURED_ROUTES) return { ok: false, error: "not_enough_candidates" };

  const toleranceBps = commitment.promise.toleranceBps;
  const comparison = compareRoutes(
    kept.map(({ m }) => (m.kind === "ok" ? { kind: "ok" as const, out: m.out } : { kind: "reverted" as const })),
    toleranceBps,
    0,
  );
  const hashes = kept.map(({ route }) => routeHash({ to: route.to, data: route.data, value: route.value }));
  const rows: CheckRow[] = kept.map(({ route, m }, index) => ({
    label: route.label,
    sold: index === 0,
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
  const band = applyNoiseBand(soldJudgement);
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
      sold: { verdict: band.verdict, rawVerdict: soldJudgement.verdict, diffBps: soldJudgement.diffBps, noiseBand: band.noiseBand },
      tca: tca ? tcaToJson(tca) : null,
      tcaHash: tca ? tcaStructHash(tca) : null,
      vendorFailures: failures,
      checkedAt: Math.floor(now() / 1000),
    },
  };
}

/**
  The route the swap card uses (the second choice made with the person on 2026-11-25):
  after a buy, the route bought; after a partial or a refund, the best route among
  the buyer's own quotes. Null if there is none.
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
