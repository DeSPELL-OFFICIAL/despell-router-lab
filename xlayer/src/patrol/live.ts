// A live judgment for one X Layer pool: read the pool now, run the round trips, compare with the committed card,
// and turn it all into the circuit's 27 input pins.
//
// The pins this side cannot fill come out on the closing side, and the README says which:
//   - decision 0 (no AI team decision), full_review 0, admin_handle 0: the stage moves only by the reflex;
//   - token_permissions_clear 0: token code is not read for powers here, and unread is not clear;
//   - amount_within_cap: the card's cap (base cap × the card's multiplier, held to the stage's ceiling) against the
//     trade's amount in; a new card's multiplier is 0, so it is false until a pool is opened.

import { amountWithinCap, cardFresh, hiddenLossBps, probeFactsFrom } from "../measure.ts";
import { judge, type Judgment, type JudgmentInput } from "../rule.ts";
import { unreadFields, type Address, type PoolCard, type PoolLiveReading } from "./card.ts";
import { codeHashMatchesCard, diffPoolCard, v3RoundTripFeeBps, type PoolChange, type RoundTripReading } from "./diff.ts";
import { newProbeNonce, openingRoundTripFrom, roundTripReadingFrom, runRoundTrips, type ProbeTarget, type RoundTripProbe } from "./probe.ts";
import { patrolBlock, readV3Pool } from "./read.ts";
import type { JsonRpc, Keccak256 } from "./rpc.ts";

/** Uniswap v3 on X Layer mainnet (developers.uniswap.org, v3 X Layer deployments) and the wrapped native coin. */
export const X_LAYER_V3 = {
  factory: "0x4b2ab38dbf28d31d467aa8993f6c2585981d6804",
  swapRouter02: "0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca",
  quoterV2: "0xd1b797d92d87b688193a2b976efc8d577d204343",
  wokb: "0xe538905cf8410324e03a5a23c1c177a474d59b2b",
} as const satisfies Record<string, Address>;

/** USD₮0 on X Layer (okx.com/help/usdt0-faq), 6 decimals. */
export const X_LAYER_USDT0: Address = "0x779ded0c9e1022225f8e0630b35a9b54be713736";

/** The pool the platform trades through: Uniswap v3 WOKB/USD₮0 0.05%, the deepest of that pair (DES-835). */
export const X_LAYER_SEEDED_POOL: Address = "0xe3be6a0137f1b0602fc1a4841686f43b340a5082";

/**
 * The base cap for one trade, in the trade's input token units: 20 USD₮0, the largest amount the swap card offers.
 * A pool's cap is this times its card's multiplier (0 for a new card).
 */
export const BASE_CAP_RAW = 20_000_000n;

// ── Operator blocks ──────────────────────────────────────────────────────────────────────────────────────────────

/** Pools, tokens and code families an operator has blocked (xlayer/cards/196/operator-blocks.json). */
export type OperatorBlocks = {
  readonly pools: readonly Address[];
  readonly tokens: readonly Address[];
  readonly codeFamilies: readonly string[];
};

export const NO_OPERATOR_BLOCKS: OperatorBlocks = { pools: [], tokens: [], codeFamilies: [] };

function addressList(value: unknown, field: string): Address[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !/^0x[0-9a-f]{40}$/u.test(item))) {
    throw new Error(`operator blocks: ${field} is not a list of lowercase addresses`);
  }
  return value as Address[];
}

export function parseOperatorBlocks(value: unknown): OperatorBlocks {
  if (typeof value !== "object" || value === null) throw new Error("operator blocks: not an object");
  const raw = value as Record<string, unknown>;
  const extra = Object.keys(raw).filter((key) => !["pools", "tokens", "codeFamilies"].includes(key));
  if (extra.length > 0) throw new Error(`operator blocks: unknown field ${extra.join(", ")}`);
  const families = raw.codeFamilies;
  if (!Array.isArray(families) || families.some((item) => typeof item !== "string")) throw new Error("operator blocks: codeFamilies is not a list of keys");
  return { pools: addressList(raw.pools, "pools"), tokens: addressList(raw.tokens, "tokens"), codeFamilies: families as string[] };
}

/**
 * The code family key (`poolCodeFamilyKey`): `<family>:<pool code>:<pool implementation code or none>:<token>,<token>`,
 * a token being `<code>/<implementation code or none>`, tokens sorted. The same code deployed again gives the same key.
 */
export function codeFamilyKey(card: PoolCard): string {
  const none = (value: string | null) => (value === null ? "none" : value.toLowerCase());
  const tokens = [0, 1].map((index) => `${card.tokenCodeHashes[index]!.toLowerCase()}/${none(card.tokenImplementationCodeHashes[index] ?? null)}`).sort();
  return `${card.family}:${card.codeHash.toLowerCase()}:${none(card.authority.implementationCodeHash)}:${tokens.join(",")}`;
}

/** An operator block covers the pool, one of its tokens, or its code family (`isOperatorBlocked`, less the deployer). */
export function operatorBlocked(card: PoolCard, blocks: OperatorBlocks): boolean {
  const has = (list: readonly string[], value: string) => list.some((item) => item.toLowerCase() === value.toLowerCase());
  return has(blocks.pools, card.pool) || card.tokens.some((token) => has(blocks.tokens, token)) || has(blocks.codeFamilies, codeFamilyKey(card));
}

// ── The judgment input ────────────────────────────────────────────────────────────────────────────────────────

/** The numbers behind the probe pins, for showing them next to the pins. */
export type LiveNumbers = {
  /** Worst round trip loss over the sizes measured, and whether any sell reverted (what the change detector reads). */
  readonly roundTrip: RoundTripReading;
  /** The same, counted only when all three sizes were measured (what an opening may rely on). */
  readonly opening: RoundTripReading;
  readonly roundTripFeeBps: number | null;
  readonly hiddenLossBps: number | null;
  readonly codeHashMatches: boolean | null;
};

export type LiveInput = {
  readonly input: JudgmentInput;
  readonly changes: readonly PoolChange[];
  readonly numbers: LiveNumbers;
};

export function liveJudgmentInput(args: {
  readonly card: PoolCard;
  readonly live: PoolLiveReading;
  readonly probes: readonly RoundTripProbe[];
  readonly nowMs: number;
  readonly blocks: OperatorBlocks;
  /** The trade's amount in, in its token's raw units; null when there is no trade yet. */
  readonly amountRaw: bigint | null;
}): LiveInput {
  const { card, live } = args;
  const roundTrip = roundTripReadingFrom(args.probes);
  const opening = openingRoundTripFrom(args.probes);
  const changes = diffPoolCard(card, live, args.nowMs, roundTrip);
  const roundTripFeeBps = card.family === "uniswap_v3" ? v3RoundTripFeeBps(live.feeRaw) : null;
  const codeHashMatches = codeHashMatchesCard(live, card);
  const input: JudgmentInput = {
    stage: card.trust,
    changes: new Set(changes.map((change) => change.kind)),
    operatorBlocked: operatorBlocked(card, args.blocks),
    decision: null,
    fullReview: false,
    adminHandleRestrict: false,
    tokenPermissionsClear: false,
    family: card.family,
    probe: probeFactsFrom({
      roundTripLossBps: opening.lossBps,
      roundTripFeeBps,
      sellReverted: opening.sellReverted,
      codeHashMatches,
    }),
    cardFresh: cardFresh(args.nowMs, card.checkedAtMs),
    amountWithinCap: amountWithinCap({
      amountRaw: args.amountRaw,
      baseCapRaw: BASE_CAP_RAW,
      capMultiplier: card.capMultiplier,
      stage: card.trust,
      origin: card.origin,
    }),
  };
  return {
    input,
    changes,
    numbers: { roundTrip, opening, roundTripFeeBps, hiddenLossBps: hiddenLossBps(opening.lossBps, roundTripFeeBps), codeHashMatches },
  };
}

/** Why a trade must wait for this judgment, or null when it may go on. */
export function holdReason(judgment: Judgment): "lane_closed" | "next_stage_blocked" | null {
  if (judgment.lane === "closed") return "lane_closed";
  if (judgment.stage === "blocked") return "next_stage_blocked";
  return null;
}

export type HoldReason = "lane_closed" | "next_stage_blocked" | "not_read" | "round_trip_unmeasured";

/**
 * Why the platform holds a trade after this step, or null when it may go on. First the circuit's answer
 * (`holdReason`); then what the platform adds on top, because the rule lets an incomplete reading through:
 *   - not_read: a live field was not read. The rule counts it only as stale (lane standard, stage kept), so a proxy
 *     moved to a beacon, or a slot that is not a clean address, would otherwise pass unseen.
 *   - round_trip_unmeasured: the three round trips were not all measured (a buy reverted, the call failed, no
 *     wrapped side). The rule raises no change for a round trip it could not run.
 */
export function platformHold(step: Pick<LivePatrol, "live" | "numbers">, judgment: Judgment): HoldReason | null {
  const closing = holdReason(judgment);
  if (closing !== null) return closing;
  if (unreadFields(step.live).length > 0) return "not_read";
  if (step.numbers.opening.lossBps === null) return "round_trip_unmeasured";
  return null;
}

/**
 * Why a patrol step may not become the pool's new card (`patrol.ts --write`), or null when it may. A card is written
 * only from a step the circuit judged as the rule did, read in full, with all three round trips measured: anything
 * else would carry an unread field or an unmeasured baseline into the card. A step whose judgment closes the lane or
 * blocks the stage is written, so the card carries the stage the rule gave, as the server's patrol does.
 */
export function cardWriteRefusal(hold: HoldReason | "circuit_differs" | null): string | null {
  switch (hold) {
    case "circuit_differs":
      return "the circuit's judgment differs from the rule's";
    case "not_read":
      return "part of the pool could not be read";
    case "round_trip_unmeasured":
      return "the round trips were not all measured";
    default:
      return null;
  }
}

// ── One patrol step ──────────────────────────────────────────────────────────────────────────────────────────────

export type LivePatrol = LiveInput & {
  readonly block: number;
  readonly live: PoolLiveReading;
  readonly probes: readonly RoundTripProbe[];
  /** The nonce the probe addresses were made with (`freshProbeAddress`), to replay the round trips. */
  readonly probeNonce: string;
  /** The rule's answer on these pins (the circuit must agree; the caller asks the chain). */
  readonly judgment: Judgment;
};

/** The round trip target for a card: the wrapped coin against the pool's other token, through SwapRouter02. */
export function probeTargetFor(card: PoolCard): ProbeTarget | null {
  const wrappedIndex = card.tokens.findIndex((token) => token.toLowerCase() === X_LAYER_V3.wokb);
  if (wrappedIndex !== 0 && wrappedIndex !== 1) return null;
  return {
    pool: card.pool,
    router: X_LAYER_V3.swapRouter02,
    wrapped: X_LAYER_V3.wokb,
    token: card.tokens[wrappedIndex === 0 ? 1 : 0],
    wrappedIndex,
  };
}

/** Read the pool, run the round trips and build the pins, all at one block. Throws RpcUnavailable when the chain was not read. */
export async function patrolPool(
  rpc: JsonRpc,
  keccak: Keccak256,
  card: PoolCard,
  options: {
    readonly nowMs: number;
    readonly blocks: OperatorBlocks;
    readonly amountRaw: bigint | null;
    readonly block?: number;
    /** A fixed nonce, to replay a step; a fresh random one by default. */
    readonly probeNonce?: string;
  },
): Promise<LivePatrol> {
  if (card.family !== "uniswap_v3") throw new Error(`patrol reads uniswap_v3 pools only, not ${card.family}`);
  const block = options.block ?? (await patrolBlock(rpc));
  const probeNonce = options.probeNonce ?? newProbeNonce();
  const live = await readV3Pool(rpc, keccak, { pool: card.pool, tokens: card.tokens, factory: X_LAYER_V3.factory, wrapped: X_LAYER_V3.wokb }, block);
  const target = probeTargetFor(card);
  const probes = target ? await runRoundTrips(rpc, keccak, target, live, block, probeNonce) : [];
  const built = liveJudgmentInput({ card, live, probes, nowMs: options.nowMs, blocks: options.blocks, amountRaw: options.amountRaw });
  return { ...built, block, live, probes, probeNonce, judgment: judge(built.input) };
}
