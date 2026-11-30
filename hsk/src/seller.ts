/*
  One seller round: take block N, let each demo seller (sellers.ts) quote its own source and measure its own routes at
  N, and make its promise on what its best route gave. A seller that has no route, or whose route did not run, has no
  offer this time.

  The promises are not signed here: the router's key lives on the relay, which
  signs when it opens the HSP order.
*/

import { randomBytes } from "node:crypto";
import type { Address, Hex } from "viem";
import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH, ROUTE_FEE_RAW, SIM_TAKER } from "./constants.ts";
import type { Commitment, CommittedRoute } from "./commitment.ts";
import { promiseHash, promiseToJson, type RouterPromise } from "./promise.ts";
import { rpcCall, type RpcOptions } from "./rpc.ts";
import { measureRoute, promiseBlock, readBalance, type Measurement, type RouteLeg } from "./simulate.ts";
import { SELLER_IDS, SELLER_SOURCES, SELLER_TOLERANCE_BPS, type SellerId } from "./sellers.ts";
import { routeHash } from "./tca.ts";
import { QUOTE_VENDORS, quoteVendors, uniswapDirectRoute, type QuoteLeg, type QuoteResult, type RouteCandidate, type Vendor, type VendorFailure, type VendorOptions } from "./vendors.ts";

/** The hash of a block, or null. */
export async function readBlockHash(rpc: RpcOptions, block: bigint): Promise<Hex | null> {
  try {
    const found = await rpcCall<{ hash?: unknown } | null>(rpc, "eth_getBlockByNumber", [`0x${block.toString(16)}`, false]);
    return typeof found?.hash === "string" && /^0x[0-9a-fA-F]{64}$/u.test(found.hash) ? (found.hash.toLowerCase() as Hex) : null;
  } catch {
    return null;
  }
}

/** How many random bytes are appended to a seller's calldata. */
export const HIDING_TAIL_BYTES = 32;

/** Fewer routes that gave something at block N than this is not a comparison. */
export const MIN_MEASURED_ROUTES = 3;

export type MarketDeps = {
  readonly rpc: RpcOptions;
  readonly vendorOptions?: VendorOptions;
  /** Tests replace the network parts. */
  readonly quote?: (leg: QuoteLeg, prefix: string, vendors?: readonly (typeof QUOTE_VENDORS)[number][]) => Promise<QuoteResult>;
  readonly measure?: (leg: RouteLeg, route: RouteCandidate, block: bigint | "latest") => Promise<Measurement>;
  readonly balance?: (block: bigint) => Promise<Awaited<ReturnType<typeof readBalance>>>;
  readonly block?: () => Promise<bigint | null>;
  /** The tail appended to a seller's calldata, hex without 0x (a recording is replayed without one). */
  readonly hidingTail?: () => string;
  /** The hash of block N (picks the seller). */
  readonly blockHash?: (block: bigint) => Promise<Hex | null>;
  /** Unix milliseconds. */
  readonly now?: () => number;
};

export type SellerFailure =
  | "no_vendor_quotes"
  | "block_unavailable"
  | "insufficient_balance"
  | "simulation_unavailable"
  | "not_enough_candidates";

/** One seller's promise in a round, with the route it sells. */
export type SellerOffer = {
  readonly sellerId: SellerId;
  readonly id: string;
  readonly promise: RouterPromise;
  readonly sold: CommittedRoute;
  /** The seller's own measured routes, best first (the sold one among them): the buyer runs them again. */
  readonly candidates: readonly CommittedRoute[];
};

export type SellerRound = {
  /** Unix seconds. */
  readonly createdAt: number;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  /** In the order of SELLER_IDS, without the sellers left out or with nothing to offer. */
  readonly offers: readonly SellerOffer[];
  /** Asked, and had nothing to offer. */
  readonly absent: readonly SellerId[];
};

export type SellerResult =
  | { readonly ok: true; readonly round: SellerRound; readonly vendorFailures: readonly VendorFailure[] }
  | { readonly ok: false; readonly error: SellerFailure; readonly vendorFailures?: readonly VendorFailure[] };

/** The commitment of one offer, as it is carried and checked (commitment.ts). */
export function offerCommitment(offer: SellerOffer, round: { readonly createdAt: number }): Commitment {
  const { out: _out, ...sold } = offer.sold;
  return {
    id: offer.id,
    sellerId: offer.sellerId,
    createdAt: round.createdAt,
    promise: promiseToJson(offer.promise),
    promiseHash: promiseHash(offer.promise),
    sold,
    candidates: offer.candidates,
    feeRaw: ROUTE_FEE_RAW.toString(),
    simTaker: SIM_TAKER,
  };
}

/** The vendors the sellers quote (Uniswap v3 needs none): what the sellers' sources name. */
const SELLER_VENDORS: readonly (typeof QUOTE_VENDORS)[number][] = QUOTE_VENDORS.filter((v) => Object.values(SELLER_SOURCES).includes(v));

/**
  A round of offers. `without`: sellers not asked again (their earlier sale ended in a refund). `after`: block N is
  taken once this is done as well (the buyer's own quotes, taken at the same moment; the sellers never see them).
*/
export async function sellerRound(
  input: { readonly sellAmount: bigint; readonly routerAddress: Address; readonly ttlSeconds: number; readonly without?: readonly SellerId[]; readonly after?: Promise<unknown> },
  deps: MarketDeps,
): Promise<SellerResult> {
  const now = deps.now ?? Date.now;
  const asked = SELLER_IDS.filter((id) => !input.without?.includes(id));
  const leg: QuoteLeg = { chainId: BASE_CHAIN_ID, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: input.sellAmount, taker: SIM_TAKER };
  const vendors = SELLER_VENDORS.filter((v) => asked.some((id) => SELLER_SOURCES[id] === v));
  const quoted = vendors.length > 0 ? await (deps.quote ?? ((l, prefix, only) => quoteVendors(l, prefix, deps.vendorOptions, only as (typeof QUOTE_VENDORS)[number][])))(leg, "seller", vendors) : { candidates: [], failures: [] };
  const built: { readonly sellerId: SellerId; readonly route: RouteCandidate }[] = asked.flatMap((sellerId) => {
    const source = SELLER_SOURCES[sellerId];
    if (source === "Uniswap v3") {
      return [
        { sellerId, route: uniswapDirectRoute(leg, "seller_uni5", 500) },
        { sellerId, route: uniswapDirectRoute(leg, "seller_uni30", 3000) },
        { sellerId, route: uniswapDirectRoute(leg, "seller_uni100", 10000) },
      ];
    }
    // Only this seller's own source, whatever else the quote brought.
    return quoted.candidates.filter((c) => c.vendor === (source as Vendor)).map((route) => ({ sellerId, route }));
  });

  await input.after;
  const block = await (deps.block ?? (() => promiseBlock(deps.rpc)))();
  if (block === null) return { ok: false, error: "block_unavailable", vendorFailures: quoted.failures };
  const blockHash = await (deps.blockHash ?? ((b) => readBlockHash(deps.rpc, b)))(block);
  if (blockHash === null) return { ok: false, error: "block_unavailable", vendorFailures: quoted.failures };
  const balance = await (deps.balance ?? ((b) => readBalance(deps.rpc, BASE_USDC.address, SIM_TAKER, b)))(block);
  if (!balance.ok) return { ok: false, error: balance.blockUnavailable ? "block_unavailable" : "simulation_unavailable", vendorFailures: quoted.failures };
  if (balance.balance < input.sellAmount) return { ok: false, error: "insufficient_balance", vendorFailures: quoted.failures };

  // A random 32-byte tail on each route's calldata, which routers ignore (measured on Base for every source): the
  // promise's hash can then not be guessed by rebuilding a public route. It is part of the committed calldata and of
  // the routeHash, so the buyer runs exactly what was promised, tail included.
  const tail = deps.hidingTail ?? (() => randomBytes(HIDING_TAIL_BYTES).toString("hex"));
  const routes = built.map(({ sellerId, route }) => ({ sellerId, route: { ...route, data: `${route.data}${tail()}` as Hex } }));

  const simLeg: RouteLeg = { from: SIM_TAKER, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: input.sellAmount };
  const measurements = await Promise.all(routes.map(({ route }) => (deps.measure ?? ((l, r, b) => measureRoute(deps.rpc, l, r, b)))(simLeg, route, block)));
  if (measurements.some((m) => m.kind === "unavailable" && m.blockUnavailable)) return { ok: false, error: "block_unavailable", vendorFailures: quoted.failures };

  const createdAt = Math.floor(now() / 1000);
  const committed = (route: RouteCandidate, out: bigint): CommittedRoute => ({
    label: route.label,
    vendor: route.vendor,
    name: route.name,
    to: route.to,
    data: route.data,
    value: route.value.toString(),
    ...(route.spender ? { spender: route.spender } : {}),
    routeHash: routeHash({ to: route.to, data: route.data, value: route.value }),
    out: out.toString(),
  });
  const offers = asked.flatMap((sellerId): SellerOffer[] => {
    // A seller simply leaves out a route it could not measure; it is its own list.
    const own = routes.flatMap((x, index) => {
      const m = measurements[index]!;
      return x.sellerId === sellerId && m.kind === "ok" && m.out > 0n ? [{ route: x.route, out: m.out }] : [];
    });
    const candidates = own.sort((x, y) => (x.out === y.out ? 0 : x.out > y.out ? -1 : 1)).map((x) => committed(x.route, x.out));
    const sold = candidates[0];
    if (!sold) return [];
    const promise: RouterPromise = {
      chainId: BigInt(BASE_CHAIN_ID),
      sellToken: BASE_USDC.address,
      buyToken: BASE_WETH.address,
      sellAmount: input.sellAmount,
      blockNumber: block,
      promisedOut: BigInt(sold.out),
      toleranceBps: SELLER_TOLERANCE_BPS,
      expiresAt: BigInt(createdAt + input.ttlSeconds),
      seller: input.routerAddress,
      routeHash: sold.routeHash,
    };
    return [{ sellerId, id: `c_${randomBytes(16).toString("hex")}`, promise, sold, candidates }];
  });
  if (offers.length === 0) return { ok: false, error: "no_vendor_quotes", vendorFailures: quoted.failures };
  const absent = asked.filter((id) => !offers.some((o) => o.sellerId === id));
  return { ok: true, round: { createdAt, blockNumber: block, blockHash, offers, absent }, vendorFailures: quoted.failures };
}
