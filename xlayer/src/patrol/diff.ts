// Card against reading: the ten change kinds, restated from the server's change detector (`diffPoolCard`).
//
//   - Same input, same list. No network and no clock (the time comes in as `nowMs`).
//   - A live null is "not read". It is never counted as a change (that would block a pool on one RPC failure); it
//     raises `stale` instead, which keeps the fast lane shut. `"none"` is "read, absent" and equals a card null.
//   - Each kind at most once, in `CHANGE_KINDS` order, each with a short human-readable before/after.
//
// One server case is left out: an old card holding a burn address as the v3 factory owner that now reads `"none"`.
// Cards here are written by this folder's own reading, which already reads a burn owner as `"none"`. Pure module.

import { ROUND_TRIP_LOSS_ABSOLUTE_BPS, STALE_AFTER_MS, FUTURE_SKEW_MS } from "../measure.ts";
import { CHANGE_KINDS, type ChangeKind } from "../rule.ts";
import { LIVE_NONE, unreadFields, type LiveField, type LiveValue, type PoolCard, type PoolLiveReading } from "./card.ts";

/** The usual range is trusted only with this many samples (`POOL_BAND_MIN_SAMPLES`). */
export const BAND_MIN_SAMPLES = 5;
/** Without a usual range the floor is a third of the largest balance seen (`POOL_RESERVE_FLOOR_DIVISOR`). */
export const RESERVE_FLOOR_DIVISOR = 3n;
/** A loss this many bp above the card's last loss is `round_trip_loss_up` (`POOL_ROUND_TRIP_LOSS_UP_BPS`). */
export const ROUND_TRIP_LOSS_UP_BPS = 50;

export type PoolChange = {
  readonly kind: ChangeKind;
  readonly before: string | null;
  readonly after: string | null;
};

/** The round trip summary the detector reads: the worst loss, and whether any sell reverted. null: not measured. */
export type RoundTripReading = {
  readonly lossBps: number | null;
  readonly sellReverted: boolean | null;
};

function lower<T extends string | null>(value: T): T {
  return (value === null ? null : value.toLowerCase()) as T;
}

/** Read and different from the card. A live `"none"` against a card value is a change; a live null is not. */
function changedTo(known: string | null, live: LiveValue<string>): boolean {
  if (live === null) return false;
  if (live === LIVE_NONE) return known !== null;
  return known !== live;
}

function firstChanged(kind: ChangeKind, fields: readonly (readonly [LiveField, string | null, LiveValue<string>])[]): PoolChange | null {
  for (const [field, known, live] of fields) {
    const cardValue = lower(known);
    const liveValue = lower(live);
    if (changedTo(cardValue, liveValue)) return { kind, before: `${field}:${cardValue ?? LIVE_NONE}`, after: `${field}:${liveValue ?? LIVE_NONE}` };
  }
  return null;
}

function rawOf(value: string): bigint | null {
  return /^[0-9]+$/u.test(value) ? BigInt(value) : null;
}

/** The first balance below its floor: the usual range's low edge when trusted, and always a third of the peak. */
function reserveBelow(card: PoolCard, live: readonly [string, string]): PoolChange | null {
  const band = card.baseline.reserveLowRaw !== null && card.baseline.samples >= BAND_MIN_SAMPLES ? card.baseline.reserveLowRaw : null;
  const peak = card.baseline.reservePeakRaw ?? card.baseline.lastReservesRaw;
  for (const index of [0, 1] as const) {
    const now = rawOf(live[index]);
    if (now === null) continue;
    const low = band === null ? null : rawOf(band[index]);
    if (low !== null && now < low) return { kind: "reserve_below_band", before: `${index}:${band![index]}`, after: `${index}:${live[index]}` };
    const top = peak === null ? null : rawOf(peak[index]);
    if (top !== null && now * RESERVE_FLOOR_DIVISOR < top) {
      return { kind: "reserve_below_band", before: `${index}:${peak![index]}`, after: `${index}:${live[index]}` };
    }
  }
  return null;
}

function roundTripLossUp(card: PoolCard, roundTrip: RoundTripReading | null): PoolChange | null {
  const now = roundTrip?.lossBps ?? null;
  if (now === null || !Number.isFinite(now)) return null;
  const before = card.baseline.roundTripLossBps;
  const up = now >= ROUND_TRIP_LOSS_ABSOLUTE_BPS || (before !== null && Number.isFinite(before) && now >= before + ROUND_TRIP_LOSS_UP_BPS);
  return up ? { kind: "round_trip_loss_up", before: before === null ? null : String(before), after: String(now) } : null;
}

/** The changes between a card and a reading (and, when measured, the round trip). Empty: nothing changed. */
export function diffPoolCard(card: PoolCard, live: PoolLiveReading, nowMs: number, roundTrip: RoundTripReading | null = null): readonly PoolChange[] {
  const found = new Map<ChangeKind, PoolChange>();
  const add = (change: PoolChange | null) => {
    if (change !== null && !found.has(change.kind)) found.set(change.kind, change);
  };

  const cardCode = lower(card.codeHash);
  const liveCode = lower(live.codeHash);
  if (changedTo(cardCode, liveCode)) add({ kind: "code_changed", before: cardCode, after: liveCode });
  add(
    firstChanged("token_code_changed", [
      ["token0_code_hash", card.tokenCodeHashes[0], live.tokenCodeHashes[0]],
      ["token1_code_hash", card.tokenCodeHashes[1], live.tokenCodeHashes[1]],
      ["token0_implementation", card.tokenImplementations[0], live.tokenImplementations[0]],
      ["token1_implementation", card.tokenImplementations[1], live.tokenImplementations[1]],
      ["token0_implementation_code_hash", card.tokenImplementationCodeHashes[0], live.tokenImplementationCodeHashes[0]],
      ["token1_implementation_code_hash", card.tokenImplementationCodeHashes[1], live.tokenImplementationCodeHashes[1]],
    ]),
  );
  add(
    firstChanged("implementation_changed", [
      ["implementation", card.authority.implementation, live.implementation],
      ["implementation_code_hash", card.authority.implementationCodeHash, live.implementationCodeHash],
    ]),
  );
  const cardOwner = lower(card.authority.owner);
  const liveOwner = lower(live.owner);
  if (changedTo(cardOwner, liveOwner)) add({ kind: "owner_changed", before: cardOwner, after: liveOwner });
  // Paused is a state: it is raised whenever the pool reads paused, even when the card already knew.
  if (live.paused === true) add({ kind: "paused", before: card.authority.paused === null ? null : String(card.authority.paused), after: "true" });
  if (changedTo(card.authority.feeRaw, live.feeRaw)) add({ kind: "fee_changed", before: card.authority.feeRaw, after: live.feeRaw });
  if (live.reservesRaw !== null) add(reserveBelow(card, live.reservesRaw));
  add(roundTripLossUp(card, roundTrip));
  if (roundTrip?.sellReverted === true) add({ kind: "sell_reverted", before: null, after: "true" });

  // A card too old, dated too far ahead, or with a clock that is not a number was not confirmed by this reading.
  const cardTimeUntrusted =
    !Number.isFinite(nowMs) ||
    !Number.isFinite(card.checkedAtMs) ||
    nowMs - card.checkedAtMs > STALE_AFTER_MS ||
    card.checkedAtMs - nowMs > FUTURE_SKEW_MS;
  // A reading from a block older than the card's (a node behind) does not confirm the card either.
  const blockBehind = !Number.isSafeInteger(live.block) || live.block < 0 || live.block < card.checkedBlock;
  if (cardTimeUntrusted) {
    add({ kind: "stale", before: Number.isFinite(card.checkedAtMs) ? String(card.checkedAtMs) : null, after: Number.isFinite(nowMs) ? String(nowMs) : null });
  } else if (blockBehind) {
    add({ kind: "stale", before: `block:${card.checkedBlock}`, after: Number.isSafeInteger(live.block) && live.block >= 0 ? `block:${live.block}` : null });
  } else {
    const unread = unreadFields(live);
    if (unread.length > 0) add({ kind: "stale", before: String(card.checkedAtMs), after: `unread:${unread.join(",")}` });
  }
  return [...found.values()].sort((a, b) => CHANGE_KINDS.indexOf(a.kind) - CHANGE_KINDS.indexOf(b.kind));
}

/**
 * Do the code fingerprints read now (pool code, both token codes, the pool's and the tokens' implementations and their
 * code) equal the card's (`codeHashMatchesCard`)? null when any of them was not read. A card null equals a live `"none"`.
 */
export function codeHashMatchesCard(live: PoolLiveReading, card: PoolCard): boolean | null {
  const pairs: readonly (readonly [string | null, LiveValue<string>])[] = [
    [card.codeHash, live.codeHash],
    [card.tokenCodeHashes[0], live.tokenCodeHashes[0]],
    [card.tokenCodeHashes[1], live.tokenCodeHashes[1]],
    [card.tokenImplementations[0], live.tokenImplementations[0]],
    [card.tokenImplementations[1], live.tokenImplementations[1]],
    [card.tokenImplementationCodeHashes[0], live.tokenImplementationCodeHashes[0]],
    [card.tokenImplementationCodeHashes[1], live.tokenImplementationCodeHashes[1]],
    [card.authority.implementation, live.implementation],
    [card.authority.implementationCodeHash, live.implementationCodeHash],
  ];
  if (pairs.some(([, now]) => now === null)) return null;
  return pairs.every(([then, now]) => (then === null ? now === LIVE_NONE : now !== LIVE_NONE && then.toLowerCase() === now!.toLowerCase()));
}

const V3_FEE_DENOMINATOR = 1_000_000n;

/**
 * A Uniswap v3 pool's round trip fee share in bp, rounded down (`v3RoundTripFeeBps`): 10⁴ × (1 − (1 − fee/10⁶)²),
 * one fee on the buy and one on the sell. 500 gives 9 (9.9975), 3000 gives 59. null for anything else.
 */
export function v3RoundTripFeeBps(feeRaw: unknown): number | null {
  if (typeof feeRaw !== "string" || !/^(0|[1-9][0-9]{0,6})$/u.test(feeRaw)) return null;
  const fee = BigInt(feeRaw);
  if (fee >= V3_FEE_DENOMINATOR) return null;
  return Number((2n * fee * V3_FEE_DENOMINATOR - fee * fee) / 100_000_000n);
}
