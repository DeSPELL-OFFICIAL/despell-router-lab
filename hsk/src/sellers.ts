/*
  The three demo sellers, and how the buying agent picks one.

  We run all three. Each routes through one source only, sells its own best route and promises exactly what that route
  gave at block N, with the same tolerance. Nobody lies, and nobody is told to sell badly: whether a sale ends in a
  purchase, a partial refund or a refund is what the same-block check finds.

    Alder   LI.FI
    Birch   OpenOcean
    Cedar   Uniswap v3 (the better of its three pools of this pair)

  Before paying, a seller's offer is its name, the block, the tolerance, the fee, the expiry and the hash of its promise.
  The route, the source and the promised output stay sealed until the fee is paid (state.ts, slot c). The hash is of the
  promise the seller signs, so nothing in it can be changed after paying. Every route also carries a random 32-byte
  tail in its calldata (the routers ignore it), so the hash cannot be guessed by rebuilding a public route.

  Everything a buyer can see before paying is the same for the three, so there is nothing to prefer. The agent's rule is
  then the block: the hash of block N, modulo the number of sellers left, in order of name. Nobody can choose the block
  or aim at a seller, and anyone can count it again. A seller whose sale ended in a refund is not picked again in this
  conversation.
*/

import type { Hex } from "viem";
import { HONEST_TOLERANCE_BPS } from "./constants.ts";
import type { Vendor } from "./vendors.ts";

export const SELLER_IDS = ["alder", "birch", "cedar"] as const;
export type SellerId = (typeof SELLER_IDS)[number];

export const SELLER_NAMES: Readonly<Record<SellerId, string>> = { alder: "Alder", birch: "Birch", cedar: "Cedar" };

/** The source each seller routes through. Shown after the fee is paid. */
export const SELLER_SOURCES: Readonly<Record<SellerId, Vendor>> = { alder: "LI.FI", birch: "OpenOcean", cedar: "Uniswap v3" };

/** The tolerance every seller promises (the same value for the three). */
export const SELLER_TOLERANCE_BPS = HONEST_TOLERANCE_BPS;

export const SELLERS_OPERATOR = "DeSpell";
export const SELLERS_BADGE = "Demo sellers run by DeSpell";
export const SELLERS_NOTE =
  "Alder, Birch and Cedar are demo sellers run by DeSpell. Each routes through one source only, sells its own best route and promises exactly what it gave. They are paid to the same address, and the source is shown after you pay.";

export function isSellerId(value: unknown): value is SellerId {
  return typeof value === "string" && (SELLER_IDS as readonly string[]).includes(value);
}

export type Choice = {
  readonly sellerId: SellerId;
  /** "block_hash": picked by the hash of block N. "only_one_left": there was nothing to pick. */
  readonly rule: "block_hash" | "only_one_left";
  /** The hash of block N, its value modulo the sellers left, and how many were left. */
  readonly blockHash: Hex;
  readonly index: number;
  readonly of: number;
};

/** The agent's pick among the sellers left, or null when there are none. Pure, and the same for any order of `sellers`. */
export function pickSeller(sellers: readonly SellerId[], blockHash: Hex): Choice | null {
  const left = [...sellers].sort();
  if (left.length === 0) return null;
  const index = Number(BigInt(blockHash) % BigInt(left.length));
  return { sellerId: left[index]!, rule: left.length === 1 ? "only_one_left" : "block_hash", blockHash, index, of: left.length };
}
