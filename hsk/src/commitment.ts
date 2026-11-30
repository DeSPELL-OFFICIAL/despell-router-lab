/*
  A commitment: the seller's promise plus what the buyer needs to check it (the
  sold route's calldata, so its hash can be recomputed) and the seller's own
  ranking (shown, never trusted).

  The server keeps commitments in memory. When a later call reaches a server
  instance that does not have one, the caller may hand the commitment back;
  `readCommitment` then checks everything that can be recomputed before using it.
*/

import { getAddress, isAddressEqual, type Address, type Hex } from "viem";
import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH, MAX_SELL_RAW, MAX_TTL_SECONDS, MIN_SELL_RAW, ROUTE_FEE_RAW, SIM_TAKER } from "./constants.ts";
import { promiseFromJson, promiseHash, promiseToJson, type RouterPromise, type RouterPromiseJson } from "./promise.ts";
import { routeHash } from "./tca.ts";
import type { RouteVerdict } from "./compare.ts";
import type { Vendor } from "./vendors.ts";

export const SCENES = ["good", "partial", "bad"] as const;
export type Scene = (typeof SCENES)[number];

export function isScene(value: unknown): value is Scene {
  return typeof value === "string" && (SCENES as readonly string[]).includes(value);
}

export type SoldRoute = {
  readonly label: string;
  readonly vendor: Vendor;
  readonly name: string;
  readonly to: Address;
  readonly data: Hex;
  /** Decimal wei. */
  readonly value: string;
  readonly spender?: Address;
  readonly routeHash: Hex;
};

/** A route the seller measured at block N, kept so the buyer can run exactly the same calldata again. */
export type CommittedRoute = SoldRoute & {
  /** What the seller measured it to give at block N (decimal base units). */
  readonly out: string;
};

export type RankingRow = {
  readonly label: string;
  readonly vendor: Vendor;
  readonly name: string;
  readonly out: string | null;
  readonly diffBps: number | null;
  readonly verdict: RouteVerdict;
};

export type Commitment = {
  /** "c_" and 32 hex characters. */
  readonly id: string;
  /** The scene asked for. */
  readonly scene: Scene;
  /** The scene the seller could actually play at this block (partial falls back to good when no route fits). */
  readonly scenePlayed: Scene;
  /** Unix seconds. */
  readonly createdAt: number;
  readonly promise: RouterPromiseJson;
  readonly promiseHash: Hex;
  readonly sold: SoldRoute;
  readonly sellerRanking: readonly RankingRow[];
  /**
    The seller's measured routes with their calldata (the sold one among them), best first. The buyer re-runs them at
    block N: same calldata, same block, same result, so the seller is judged first against its own alternatives.
    Routes that would make the commitment state too large are left out, worst first (never the sold or the best one).
  */
  readonly candidates: readonly CommittedRoute[];
  /** Route fee in the settlement token's base units. */
  readonly feeRaw: string;
  /** The simulation address the seller measured from (and the buyer measures from). */
  readonly simTaker: Address;
};

export function isCommitmentId(value: unknown): value is string {
  return typeof value === "string" && /^c_[0-9a-f]{32}$/u.test(value);
}

function isVendor(value: unknown): value is Vendor {
  return value === "LI.FI" || value === "KyberSwap" || value === "OpenOcean" || value === "Uniswap v3";
}

export type CommitmentContext = {
  /** The router address promises must name as seller (the relay's, or the simulated one). */
  readonly routerAddress: Address;
  /** Unix seconds. */
  readonly nowSec: number;
};

/**
  Checks a commitment that came back from a caller. Returns it (with the promise
  parsed) only if the pair, amount, fee and simulation address are the demo's,
  the seller is the expected router, the route hash matches the calldata, the
  promise hash matches the promise, and the times make sense. Otherwise null.
*/
export function readCommitment(value: unknown, context: CommitmentContext): { commitment: Commitment; promise: RouterPromise } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>;
  if (!isCommitmentId(c.id) || !isScene(c.scene) || !isScene(c.scenePlayed)) return null;
  if (!Number.isSafeInteger(c.createdAt) || (c.createdAt as number) > context.nowSec + 60) return null;
  const promise = promiseFromJson(c.promise);
  if (!promise) return null;
  if (promise.chainId !== BigInt(BASE_CHAIN_ID)) return null;
  if (!isAddressEqual(promise.sellToken, BASE_USDC.address) || !isAddressEqual(promise.buyToken, BASE_WETH.address)) return null;
  if (promise.sellAmount < MIN_SELL_RAW || promise.sellAmount > MAX_SELL_RAW) return null;
  if (!isAddressEqual(promise.seller, context.routerAddress)) return null;
  const created = BigInt(c.createdAt as number);
  if (promise.expiresAt <= created || promise.expiresAt - created > BigInt(MAX_TTL_SECONDS)) return null;
  if (c.feeRaw !== ROUTE_FEE_RAW.toString()) return null;
  if (typeof c.simTaker !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(c.simTaker) || !isAddressEqual(c.simTaker as Address, SIM_TAKER)) return null;

  const sold = c.sold as Record<string, unknown> | null;
  if (!sold || typeof sold !== "object") return null;
  if (typeof sold.label !== "string" || !isVendor(sold.vendor) || typeof sold.name !== "string") return null;
  if (typeof sold.to !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(sold.to)) return null;
  if (typeof sold.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/u.test(sold.data) || sold.data.length > 2 + 2 * 12 * 1024) return null;
  if (typeof sold.value !== "string" || !/^\d{1,78}$/u.test(sold.value)) return null;
  if (sold.spender !== undefined && (typeof sold.spender !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(sold.spender))) return null;
  const computed = routeHash({ to: getAddress(sold.to), data: sold.data as Hex, value: BigInt(sold.value) });
  if (typeof sold.routeHash !== "string" || sold.routeHash.toLowerCase() !== computed || promise.routeHash !== computed) return null;
  if (typeof c.promiseHash !== "string" || c.promiseHash.toLowerCase() !== promiseHash(promise)) return null;
  if (!Array.isArray(c.sellerRanking) || c.sellerRanking.length > 10) return null;
  if (!Array.isArray(c.candidates) || c.candidates.length === 0 || c.candidates.length > 8) return null;
  const candidates: CommittedRoute[] = [];
  for (const raw of c.candidates as unknown[]) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.label !== "string" || !isVendor(r.vendor) || typeof r.name !== "string") return null;
    if (typeof r.to !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(r.to)) return null;
    if (typeof r.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/u.test(r.data) || r.data.length > 2 + 2 * 12 * 1024) return null;
    if (typeof r.value !== "string" || !/^\d{1,78}$/u.test(r.value) || typeof r.out !== "string" || !/^\d{1,78}$/u.test(r.out)) return null;
    if (r.spender !== undefined && (typeof r.spender !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(r.spender))) return null;
    const hash = routeHash({ to: getAddress(r.to), data: r.data as Hex, value: BigInt(r.value) });
    if (typeof r.routeHash !== "string" || r.routeHash.toLowerCase() !== hash) return null;
    candidates.push({
      label: r.label.slice(0, 40),
      vendor: r.vendor,
      name: r.name.slice(0, 60),
      to: getAddress(r.to),
      data: r.data.toLowerCase() as Hex,
      value: r.value,
      ...(typeof r.spender === "string" ? { spender: getAddress(r.spender) } : {}),
      routeHash: hash,
      out: r.out,
    });
  }
  // The sold route must be one of the routes the seller measured.
  if (!candidates.some((r) => r.routeHash === computed)) return null;

  const commitment: Commitment = {
    id: c.id,
    scene: c.scene,
    scenePlayed: c.scenePlayed,
    createdAt: c.createdAt as number,
    promise: promiseToJson(promise),
    promiseHash: promiseHash(promise),
    sold: {
      label: sold.label,
      vendor: sold.vendor,
      name: sold.name.slice(0, 60),
      to: getAddress(sold.to),
      data: sold.data.toLowerCase() as Hex,
      value: sold.value,
      ...(typeof sold.spender === "string" ? { spender: getAddress(sold.spender) } : {}),
      routeHash: computed,
    },
    sellerRanking: (c.sellerRanking as unknown[]).flatMap((row): RankingRow[] => {
      const r = row as Record<string, unknown> | null;
      if (!r || typeof r.label !== "string" || !isVendor(r.vendor) || typeof r.name !== "string") return [];
      const out = typeof r.out === "string" && /^\d{1,78}$/u.test(r.out) ? r.out : null;
      const diffBps = Number.isSafeInteger(r.diffBps) ? (r.diffBps as number) : null;
      const verdict = r.verdict === "best" || r.verdict === "within_tolerance" || r.verdict === "worse" || r.verdict === "reverted" ? r.verdict : "reverted";
      return [{ label: r.label.slice(0, 40), vendor: r.vendor, name: r.name.slice(0, 60), out, diffBps, verdict }];
    }),
    candidates,
    feeRaw: ROUTE_FEE_RAW.toString(),
    simTaker: SIM_TAKER,
  };
  return { commitment, promise };
}
