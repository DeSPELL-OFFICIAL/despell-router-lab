// The pool card (what the patrol remembers about one pool) and the live reading it is compared with.
//
// Restated from the server's patrol types (`PoolCard`, `PoolLiveReading`, `POOL_LIVE_FIELDS`), for X Layer mainnet
// (chain 196) instead of GIWA Sepolia. Two card fields are left out because nothing on this side reads them: the
// fingerprint (the AI team's key for reusing an earlier answer) and the deployer (filled by a separate job). The
// token permission facts are left out of the reading: this side does not read token code for powers, so the
// `token_permissions_clear` pin is always false (unread is not clear), which keeps any pool from opening.
//
// Cards are committed JSON (xlayer/cards/196/<pool>.json), written by `node scripts/patrol.ts --write`. Addresses and
// hashes are lowercase; raw integers are decimal strings. Pure module.

import { CAP_CEILINGS } from "../measure.ts";
import { FAMILIES, STAGES, type Family, type Stage } from "../rule.ts";

export const PATROL_CHAIN_ID = 196;

export type Address = `0x${string}`;
export type Hash = `0x${string}`;

/** A live field that was read and is absent (no owner, not a proxy, no pause switch). Not the same as null (not read). */
export const LIVE_NONE = "none";
export type LiveNone = typeof LIVE_NONE;
/** A live field: a value, `"none"` (read, absent) or null (could not be read). */
export type LiveValue<T> = T | LiveNone | null;

export const CARD_ORIGINS = ["seeded", "registered"] as const;
export type CardOrigin = (typeof CARD_ORIGINS)[number];

export type PoolCard = {
  readonly chainId: number;
  readonly pool: Address;
  readonly family: Family;
  readonly origin: CardOrigin;
  readonly tokens: readonly [Address, Address];
  // identity
  /** keccak256 of the pool's runtime code. */
  readonly codeHash: Hash;
  readonly tokenCodeHashes: readonly [Hash, Hash];
  /** Each token's EIP-1967 implementation address and its code hash; null when the token is not a proxy. */
  readonly tokenImplementations: readonly [Address | null, Address | null];
  readonly tokenImplementationCodeHashes: readonly [Hash | null, Hash | null];
  // authority
  readonly authority: {
    /** Uniswap v3: the factory's owner, who sets the protocol's share of the fee. null when there is none. */
    readonly owner: Address | null;
    /** null: the pool has no pause switch (Uniswap v3 has none). */
    readonly paused: boolean | null;
    /** Uniswap v3: the pool's `fee()` in millionths (fixed for the pool). */
    readonly feeRaw: string | null;
    /** The pool's EIP-1967 implementation; null when the pool is not a proxy. */
    readonly implementation: Address | null;
    readonly implementationCodeHash: Hash | null;
  };
  // usual shape
  readonly baseline: {
    readonly lastReservesRaw: readonly [string, string] | null;
    /** The largest balance seen per token; never goes down. The fixed floor is a third of it. */
    readonly reservePeakRaw: readonly [string, string] | null;
    /** The usual range's low edge per token, set by a calibration this side does not run: always null here. */
    readonly reserveLowRaw: readonly [string, string] | null;
    /** The worst round trip loss of the last reading (bp), or null when it was not measured. */
    readonly roundTripLossBps: number | null;
    readonly samples: number;
  };
  // history
  readonly trust: Stage;
  readonly capMultiplier: number;
  readonly checkedAtMs: number;
  readonly checkedBlock: number;
};

/** The live field names, in the order the `stale` change lists unread fields (`POOL_LIVE_FIELDS`). */
export const LIVE_FIELDS = [
  "code_hash",
  "token0_code_hash",
  "token1_code_hash",
  "token0_implementation",
  "token1_implementation",
  "token0_implementation_code_hash",
  "token1_implementation_code_hash",
  "implementation",
  "implementation_code_hash",
  "owner",
  "paused",
  "fee_raw",
  "reserves",
] as const;
export type LiveField = (typeof LIVE_FIELDS)[number];

/** One reading of a pool at one block. Every null means "could not be read". */
export type PoolLiveReading = {
  readonly block: number;
  readonly codeHash: Hash | null;
  readonly tokenCodeHashes: readonly [Hash | null, Hash | null];
  readonly tokenImplementations: readonly [LiveValue<Address>, LiveValue<Address>];
  readonly tokenImplementationCodeHashes: readonly [LiveValue<Hash>, LiveValue<Hash>];
  readonly owner: LiveValue<Address>;
  readonly paused: LiveValue<boolean>;
  readonly feeRaw: LiveValue<string>;
  readonly implementation: LiveValue<Address>;
  readonly implementationCodeHash: LiveValue<Hash>;
  readonly reservesRaw: readonly [string, string] | null;
};

/** A live value as a card value: `"none"` and null both become null. */
export function cardValue<T>(value: LiveValue<T>): T | null {
  return value === null || value === LIVE_NONE ? null : (value as T);
}

// ── Validation ────────────────────────────────────────────────────────────────────────────────────────────────────

const ADDRESS = /^0x[0-9a-f]{40}$/u;
const HASH = /^0x[0-9a-f]{64}$/u;
const RAW = /^(0|[1-9][0-9]{0,77})$/u;

class CardError extends Error {}

function fail(path: string, why: string): never {
  throw new CardError(`card ${path}: ${why}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "not an object");
  return value as Record<string, unknown>;
}

function pair(value: unknown, path: string): readonly [unknown, unknown] {
  if (!Array.isArray(value) || value.length !== 2) fail(path, "not a pair");
  return [value[0], value[1]];
}

function address(value: unknown, path: string): Address {
  if (typeof value !== "string" || !ADDRESS.test(value)) fail(path, "not a lowercase address");
  return value as Address;
}

function hash(value: unknown, path: string): Hash {
  if (typeof value !== "string" || !HASH.test(value)) fail(path, "not a lowercase 32-byte hash");
  return value as Hash;
}

function orNull<T>(read: (value: unknown, path: string) => T): (value: unknown, path: string) => T | null {
  return (value, path) => (value === null ? null : read(value, path));
}

function raw(value: unknown, path: string): string {
  if (typeof value !== "string" || !RAW.test(value)) fail(path, "not a decimal integer string");
  return value;
}

function rawPair(value: unknown, path: string): readonly [string, string] | null {
  if (value === null) return null;
  const [a, b] = pair(value, path);
  return [raw(a, `${path}[0]`), raw(b, `${path}[1]`)];
}

function safeInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail(path, "not a whole number from 0");
  return value;
}

function oneOf<T extends string>(list: readonly T[], value: unknown, path: string): T {
  if (typeof value !== "string" || !(list as readonly string[]).includes(value)) fail(path, `not one of ${list.join(", ")}`);
  return value as T;
}

function keysOnly(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length > 0) fail(path, `unknown field ${extra.join(", ")}`);
}

const CARD_KEYS = [
  "chainId",
  "pool",
  "family",
  "origin",
  "tokens",
  "codeHash",
  "tokenCodeHashes",
  "tokenImplementations",
  "tokenImplementationCodeHashes",
  "authority",
  "baseline",
  "trust",
  "capMultiplier",
  "checkedAtMs",
  "checkedBlock",
] as const;

/** A card read from JSON, checked field by field. Throws on anything out of shape (a card is never half trusted). */
export function parseCard(value: unknown): PoolCard {
  const card = record(value, "");
  keysOnly(card, CARD_KEYS, "");
  if (card.chainId !== PATROL_CHAIN_ID) fail("chainId", `not ${PATROL_CHAIN_ID}`);
  const tokens = pair(card.tokens, "tokens");
  const tokenCodeHashes = pair(card.tokenCodeHashes, "tokenCodeHashes");
  const tokenImplementations = pair(card.tokenImplementations, "tokenImplementations");
  const tokenImplementationCodeHashes = pair(card.tokenImplementationCodeHashes, "tokenImplementationCodeHashes");
  const authority = record(card.authority, "authority");
  keysOnly(authority, ["owner", "paused", "feeRaw", "implementation", "implementationCodeHash"], "authority");
  const baseline = record(card.baseline, "baseline");
  keysOnly(baseline, ["lastReservesRaw", "reservePeakRaw", "reserveLowRaw", "roundTripLossBps", "samples"], "baseline");
  const addressOrNull = orNull(address);
  const hashOrNull = orNull(hash);
  if (authority.paused !== null && typeof authority.paused !== "boolean") fail("authority.paused", "not a boolean or null");
  const loss = baseline.roundTripLossBps;
  if (loss !== null && (typeof loss !== "number" || !Number.isFinite(loss))) fail("baseline.roundTripLossBps", "not a number or null");
  const cap = card.capMultiplier;
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0) fail("capMultiplier", "not a number from 0");
  const parsed: PoolCard = {
    chainId: PATROL_CHAIN_ID,
    pool: address(card.pool, "pool"),
    family: oneOf(FAMILIES, card.family, "family"),
    origin: oneOf(CARD_ORIGINS, card.origin, "origin"),
    tokens: [address(tokens[0], "tokens[0]"), address(tokens[1], "tokens[1]")],
    codeHash: hash(card.codeHash, "codeHash"),
    tokenCodeHashes: [hash(tokenCodeHashes[0], "tokenCodeHashes[0]"), hash(tokenCodeHashes[1], "tokenCodeHashes[1]")],
    tokenImplementations: [
      addressOrNull(tokenImplementations[0], "tokenImplementations[0]"),
      addressOrNull(tokenImplementations[1], "tokenImplementations[1]"),
    ],
    tokenImplementationCodeHashes: [
      hashOrNull(tokenImplementationCodeHashes[0], "tokenImplementationCodeHashes[0]"),
      hashOrNull(tokenImplementationCodeHashes[1], "tokenImplementationCodeHashes[1]"),
    ],
    authority: {
      owner: addressOrNull(authority.owner, "authority.owner"),
      paused: authority.paused as boolean | null,
      feeRaw: orNull(raw)(authority.feeRaw, "authority.feeRaw"),
      implementation: addressOrNull(authority.implementation, "authority.implementation"),
      implementationCodeHash: hashOrNull(authority.implementationCodeHash, "authority.implementationCodeHash"),
    },
    baseline: {
      lastReservesRaw: rawPair(baseline.lastReservesRaw, "baseline.lastReservesRaw"),
      reservePeakRaw: rawPair(baseline.reservePeakRaw, "baseline.reservePeakRaw"),
      reserveLowRaw: rawPair(baseline.reserveLowRaw, "baseline.reserveLowRaw"),
      roundTripLossBps: loss as number | null,
      samples: safeInt(baseline.samples, "baseline.samples"),
    },
    trust: oneOf(STAGES, card.trust, "trust"),
    capMultiplier: cap,
    checkedAtMs: safeInt(card.checkedAtMs, "checkedAtMs"),
    checkedBlock: safeInt(card.checkedBlock, "checkedBlock"),
  };
  // An implementation and its code hash come together (both null when the holder is not a proxy).
  for (const index of [0, 1] as const) {
    if ((parsed.tokenImplementations[index] === null) !== (parsed.tokenImplementationCodeHashes[index] === null)) {
      fail(`tokenImplementations[${index}]`, "address and code hash must both be set or both be null");
    }
  }
  if ((parsed.authority.implementation === null) !== (parsed.authority.implementationCodeHash === null)) {
    fail("authority.implementation", "address and code hash must both be set or both be null");
  }
  return parsed;
}

// ── Writing a card from a reading ──────────────────────────────────────────────────────────────────────────────────

/** Field names of a reading that could not be read, in `LIVE_FIELDS` order. */
export function unreadFields(live: PoolLiveReading): LiveField[] {
  const read: Record<LiveField, unknown> = {
    code_hash: live.codeHash,
    token0_code_hash: live.tokenCodeHashes[0],
    token1_code_hash: live.tokenCodeHashes[1],
    token0_implementation: live.tokenImplementations[0], // secret-scan: allow (an address read on chain)
    token1_implementation: live.tokenImplementations[1], // secret-scan: allow (an address read on chain)
    token0_implementation_code_hash: live.tokenImplementationCodeHashes[0],
    token1_implementation_code_hash: live.tokenImplementationCodeHashes[1],
    implementation: live.implementation,
    implementation_code_hash: live.implementationCodeHash,
    owner: live.owner,
    paused: live.paused,
    fee_raw: live.feeRaw,
    reserves: live.reservesRaw,
  };
  return LIVE_FIELDS.filter((field) => read[field] == null);
}

function larger(a: string, b: string): string {
  return BigInt(a) >= BigInt(b) ? a : b;
}

/**
 * The card after a reading: identity and authority from the reading, the reserves folded into the peak, the loss
 * replaced when it was measured, one more sample, and the stage the patrol step wrote. A first card (no `previous`)
 * starts at `unknown` with a zero cap. Refuses a reading with an unread field: a committed card is a promise that
 * every field was seen.
 */
export function cardAfterReading(input: {
  readonly previous: PoolCard | null;
  readonly pool: Address;
  readonly family: Family;
  readonly tokens: readonly [Address, Address];
  readonly live: PoolLiveReading;
  readonly roundTripLossBps: number | null;
  readonly nowMs: number;
  /** The stage the patrol step writes (the circuit's next stage). Ignored for a first card. */
  readonly trust: Stage;
}): PoolCard {
  const { live, previous } = input;
  const unread = unreadFields(live);
  if (unread.length > 0) throw new CardError(`not writing a card from a reading with unread fields: ${unread.join(", ")}`);
  const reserves = live.reservesRaw!;
  const peak = previous?.baseline.reservePeakRaw;
  return {
    chainId: PATROL_CHAIN_ID,
    pool: input.pool,
    family: input.family,
    origin: previous?.origin ?? "seeded",
    tokens: input.tokens,
    codeHash: live.codeHash!,
    tokenCodeHashes: [live.tokenCodeHashes[0]!, live.tokenCodeHashes[1]!], // secret-scan: allow (code hashes read on chain)
    tokenImplementations: [cardValue(live.tokenImplementations[0]), cardValue(live.tokenImplementations[1])],
    tokenImplementationCodeHashes: [cardValue(live.tokenImplementationCodeHashes[0]), cardValue(live.tokenImplementationCodeHashes[1])],
    authority: {
      owner: cardValue(live.owner),
      paused: cardValue(live.paused),
      feeRaw: cardValue(live.feeRaw),
      implementation: cardValue(live.implementation),
      implementationCodeHash: cardValue(live.implementationCodeHash),
    },
    baseline: {
      lastReservesRaw: reserves,
      reservePeakRaw: peak ? [larger(peak[0], reserves[0]), larger(peak[1], reserves[1])] : reserves,
      reserveLowRaw: null,
      roundTripLossBps: input.roundTripLossBps ?? previous?.baseline.roundTripLossBps ?? null,
      samples: (previous?.baseline.samples ?? 0) + 1,
    },
    trust: previous === null ? "unknown" : input.trust,
    // The multiplier never stays above its stage's ceiling (`POOL_TRUST_CAP_MULTIPLIER`).
    capMultiplier: previous === null ? 0 : Math.min(previous.capMultiplier, CAP_CEILINGS[input.trust]),
    checkedAtMs: input.nowMs,
    checkedBlock: live.block,
  };
}

/** The card as committed JSON (two-space indent, trailing newline). */
export function cardText(card: PoolCard): string {
  return `${JSON.stringify(card, null, 2)}\n`;
}
