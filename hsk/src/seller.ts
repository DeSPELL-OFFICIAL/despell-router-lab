/*
  The demo seller router. It quotes the three vendors plus three Uniswap v3
  pools of the pair, takes block N, measures every route at N, and sells one by
  scene:

    good     the best route it measured, tolerance 10 bps.
    partial  a route 3 to 49 bps worse than its best (the one nearest -20), with
             the tolerance widened to cover the gap: the buyer will find it worse
             but within tolerance. -1 and -2 are the buyer's noise band and below
             -49 the partial share formula would clamp, so neither is chosen.
             With no route in that window at this block it sells the best and
             says so (scenePlayed "good").
    bad      the worst route it measured, claimed as best with tolerance 10 bps.

  The promise is not signed here: the router's key lives on the relay, which
  signs when it opens the HSP order.
*/

import { randomBytes } from "node:crypto";
import type { Address } from "viem";
import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH, HONEST_TOLERANCE_BPS, ROUTE_FEE_RAW, SIM_TAKER } from "./constants.ts";
import { compareRoutes, type Comparison } from "./compare.ts";
import type { Commitment, CommittedRoute, RankingRow, Scene } from "./commitment.ts";
import { promiseHash, promiseToJson, type RouterPromise } from "./promise.ts";
import type { RpcOptions } from "./rpc.ts";
import { measureRoute, promiseBlock, readBalance, type Measurement, type RouteLeg } from "./simulate.ts";
import { routeHash } from "./tca.ts";
import { quoteVendors, uniswapDirectRoute, type QuoteLeg, type QuoteResult, type RouteCandidate, type VendorFailure, type VendorOptions } from "./vendors.ts";

const PARTIAL_TARGET_BPS = -20;
const PARTIAL_WORST_BPS = -49;
const PARTIAL_BEST_BPS = -3;
/** The buyer's own quotes can beat the seller's best by a few bps; the partial tolerance leaves room for that. */
const PARTIAL_MARGIN_BPS = 6;
/** Fewer measured routes than this is not a comparison. */
export const MIN_MEASURED_ROUTES = 3;

export type MarketDeps = {
  readonly rpc: RpcOptions;
  readonly vendorOptions?: VendorOptions;
  /** Tests replace the network parts. */
  readonly quote?: (leg: QuoteLeg, prefix: string) => Promise<QuoteResult>;
  readonly measure?: (leg: RouteLeg, route: RouteCandidate, block: bigint | "latest") => Promise<Measurement>;
  readonly balance?: (block: bigint) => Promise<Awaited<ReturnType<typeof readBalance>>>;
  readonly block?: () => Promise<bigint | null>;
  /** Unix milliseconds. */
  readonly now?: () => number;
};

export type SellerFailure =
  | "no_vendor_quotes"
  | "block_unavailable"
  | "insufficient_balance"
  | "simulation_unavailable"
  | "not_enough_candidates";

export type SellerResult =
  | { readonly ok: true; readonly commitment: Commitment; readonly promise: RouterPromise; readonly vendorFailures: readonly VendorFailure[] }
  | { readonly ok: false; readonly error: SellerFailure; readonly vendorFailures?: readonly VendorFailure[] };

export function partialTolerance(diffBps: number): number {
  return Math.ceil((Math.abs(diffBps) + PARTIAL_MARGIN_BPS) / 5) * 5;
}

type Measured = { readonly route: RouteCandidate; readonly out: bigint; readonly diffBps: number };

/** Picks the route to sell. Pure. `measured` holds only routes that ran and received something. */
export function pickSold(scene: Scene, measured: readonly Measured[], best: Measured): { pick: Measured; toleranceBps: number; played: Scene } {
  if (scene === "bad") {
    const worst = measured.reduce((a, b) => (b.diffBps < a.diffBps ? b : a));
    return { pick: worst, toleranceBps: HONEST_TOLERANCE_BPS, played: "bad" };
  }
  if (scene === "partial") {
    const window = measured.filter((m) => m.diffBps <= PARTIAL_BEST_BPS && m.diffBps >= PARTIAL_WORST_BPS);
    if (window.length > 0) {
      const pick = window.reduce((a, b) => (Math.abs(b.diffBps - PARTIAL_TARGET_BPS) < Math.abs(a.diffBps - PARTIAL_TARGET_BPS) ? b : a));
      return { pick, toleranceBps: partialTolerance(pick.diffBps), played: "partial" };
    }
  }
  return { pick: best, toleranceBps: HONEST_TOLERANCE_BPS, played: "good" };
}

function rankingRows(routes: readonly RouteCandidate[], comparison: Comparison, measurements: readonly Measurement[]): RankingRow[] {
  return routes
    .map((route, index) => ({
      label: route.label,
      vendor: route.vendor,
      name: route.name,
      out: measurements[index]?.kind === "ok" ? (measurements[index] as { out: bigint }).out.toString() : null,
      diffBps: comparison.judgements[index]?.diffBps ?? null,
      verdict: comparison.judgements[index]?.verdict ?? "reverted",
    }))
    .sort((a, b) => {
      if (a.out === null || b.out === null) return a.out === null ? (b.out === null ? 0 : 1) : -1;
      const x = BigInt(a.out);
      const y = BigInt(b.out);
      return x === y ? 0 : x > y ? -1 : 1;
    });
}

export async function sellerCommit(
  input: { readonly sellAmount: bigint; readonly scene: Scene; readonly routerAddress: Address; readonly ttlSeconds: number },
  deps: MarketDeps,
): Promise<SellerResult> {
  const now = deps.now ?? Date.now;
  const leg: QuoteLeg = { chainId: BASE_CHAIN_ID, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: input.sellAmount, taker: SIM_TAKER };
  const quoted = await (deps.quote ?? ((l, prefix) => quoteVendors(l, prefix, deps.vendorOptions)))(leg, "seller");
  if (quoted.candidates.length === 0) return { ok: false, error: "no_vendor_quotes", vendorFailures: quoted.failures };
  const routes: RouteCandidate[] = [
    ...quoted.candidates,
    uniswapDirectRoute(leg, "seller_uni5", 500),
    uniswapDirectRoute(leg, "seller_uni30", 3000),
    uniswapDirectRoute(leg, "seller_uni100", 10000),
  ];

  const block = await (deps.block ?? (() => promiseBlock(deps.rpc)))();
  if (block === null) return { ok: false, error: "block_unavailable", vendorFailures: quoted.failures };
  const balance = await (deps.balance ?? ((b) => readBalance(deps.rpc, BASE_USDC.address, SIM_TAKER, b)))(block);
  if (!balance.ok) return { ok: false, error: balance.blockUnavailable ? "block_unavailable" : "simulation_unavailable", vendorFailures: quoted.failures };
  if (balance.balance < input.sellAmount) return { ok: false, error: "insufficient_balance", vendorFailures: quoted.failures };

  const simLeg: RouteLeg = { from: SIM_TAKER, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: input.sellAmount };
  const measurements = await Promise.all(routes.map((route) => (deps.measure ?? ((l, r, b) => measureRoute(deps.rpc, l, r, b)))(simLeg, route, block)));
  if (measurements.some((m) => m.kind === "unavailable" && m.blockUnavailable)) return { ok: false, error: "block_unavailable", vendorFailures: quoted.failures };
  // The seller simply leaves out a route it could not measure; it is its own list.
  const usable = routes.map((route, index) => ({ route, m: measurements[index]! })).filter((x) => x.m.kind !== "unavailable");
  const comparison = compareRoutes(
    usable.map((x) => (x.m.kind === "ok" ? { kind: "ok" as const, out: x.m.out } : { kind: "reverted" as const })),
    HONEST_TOLERANCE_BPS,
  );
  const measured: Measured[] = usable.flatMap((x, index) => {
    const diffBps = comparison.judgements[index]?.diffBps;
    return x.m.kind === "ok" && x.m.out > 0n && diffBps !== null && diffBps !== undefined ? [{ route: x.route, out: x.m.out, diffBps }] : [];
  });
  if (measured.length < MIN_MEASURED_ROUTES || comparison.bestIndex === null) return { ok: false, error: "not_enough_candidates", vendorFailures: quoted.failures };
  const bestRoute = usable[comparison.bestIndex]!.route;
  const best = measured.find((m) => m.route.label === bestRoute.label)!;
  const { pick, toleranceBps, played } = pickSold(input.scene, measured, best);

  const createdAt = Math.floor(now() / 1000);
  const sold = pick.route;
  const hash = routeHash({ to: sold.to, data: sold.data, value: sold.value });
  const promise: RouterPromise = {
    chainId: BigInt(BASE_CHAIN_ID),
    sellToken: BASE_USDC.address,
    buyToken: BASE_WETH.address,
    sellAmount: input.sellAmount,
    blockNumber: block,
    promisedOut: pick.out,
    toleranceBps,
    expiresAt: BigInt(createdAt + input.ttlSeconds),
    seller: input.routerAddress,
    routeHash: hash,
  };
  const commitment: Commitment = {
    id: `c_${randomBytes(16).toString("hex")}`,
    scene: input.scene,
    scenePlayed: played,
    createdAt,
    promise: promiseToJson(promise),
    promiseHash: promiseHash(promise),
    sold: {
      label: sold.label,
      vendor: sold.vendor,
      name: sold.name,
      to: sold.to,
      data: sold.data,
      value: sold.value.toString(),
      ...(sold.spender ? { spender: sold.spender } : {}),
      routeHash: hash,
    },
    sellerRanking: rankingRows(
      usable.map((x) => x.route),
      comparison,
      usable.map((x) => x.m),
    ),
    candidates: [...measured]
      .sort((a, b) => (a.out === b.out ? 0 : a.out > b.out ? -1 : 1))
      .map(
        (m): CommittedRoute => ({
          label: m.route.label,
          vendor: m.route.vendor,
          name: m.route.name,
          to: m.route.to,
          data: m.route.data,
          value: m.route.value.toString(),
          ...(m.route.spender ? { spender: m.route.spender } : {}),
          routeHash: routeHash({ to: m.route.to, data: m.route.data, value: m.route.value }),
          out: m.out.toString(),
        }),
      ),
    feeRaw: ROUTE_FEE_RAW.toString(),
    simTaker: SIM_TAKER,
  };
  return { ok: true, commitment, promise, vendorFailures: quoted.failures };
}
