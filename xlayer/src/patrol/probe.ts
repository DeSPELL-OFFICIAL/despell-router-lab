// The virtual round trip: buy the pool's token with native coin and sell it straight back, at one block, without
// sending anything. Restated from the server's round trip probe (`roundTripAmounts`, `lossBpsOf`,
// `poolRoundTripReadingFrom`, `poolOpeningRoundTripFrom`), with one difference in how it runs:
//
//   The server simulates the trader's calls with `eth_simulateV1`. X Layer's public RPC does not offer that method,
//   so here a plain `eth_call` places RoundTripProbe's runtime code (contracts/src/RoundTripProbe.sol) at a fresh
//   address with a state override, gives it the native coin, and asks it for one buy and one sell through
//   SwapRouter02. One call per size, each from the same block's state, so the sizes do not move each other's price.
//
// Sizes are a share of the wrapped coin the pool holds (0.1%, 1%, 5%), so no price is needed. The call carries a
// real gas price (1 gwei, above X Layer's base fee) from a funded fresh account, so a token that hides its trap
// when the gas price is zero is not fooled into looking clean.
//
// A second difference: the probe's addresses mix in a random nonce per step (the server's seed is pool and block
// only). This code is public, so a seed without a nonce would let a token work out the probe's address at that
// block and treat it kindly. The nonce is returned with the step so a run can be replayed. A token can still tell
// the probe apart by its code (a trader's account has none); the README lists that limit.

import { ROUND_TRIP_PROBE_RUNTIME } from "./probe-code.ts";
import type { Address, PoolLiveReading } from "./card.ts";
import type { RoundTripReading } from "./diff.ts";
import { abiWord, callOrNull, toHexQuantity, wordOf, type Hex, type JsonRpc, type Keccak256 } from "./rpc.ts";

/** Round trip sizes, in bp of the wrapped coin the pool holds (`ROUND_TRIP_SIZE_BPS`). */
export const ROUND_TRIP_SIZE_BPS = { small: 10n, mid: 100n, large: 500n } as const;
export type RoundTripSize = keyof typeof ROUND_TRIP_SIZE_BPS;
export const ROUND_TRIP_SIZES: readonly RoundTripSize[] = ["small", "mid", "large"];

/** Native coin given to the probe on top of the amount, and to the caller for gas (1 OKB). */
export const PROBE_HEADROOM_WEI = 10n ** 18n;
/** The call's gas price (1 gwei). */
export const PROBE_GAS_PRICE_WEI = 1_000_000_000n;
/**
 * The call's gas limit, shared by the buy, the approval and the sell. A buy that takes all of the pool's liquidity on
 * one side walks the empty ticks to the highest price: on 2026-12-07 (block 77852449) the 5% buy used 2.72M gas, and
 * under the 3M first used here the sell then ran out of gas, which the probe's `catch` reads as a reverted sell. The
 * server gives each of its simulated calls 3M instead (`PROBE_CALL_GAS`), so a leg needing between 3M and about 7M
 * passes here and reads as reverted there.
 */
export const PROBE_CALL_GAS = 10_000_000n;

/** RoundTripProbe's status codes. */
export const PROBE_STATUSES = ["ok", "buy_reverted", "nothing_arrived", "approve_failed", "sell_reverted"] as const;
export type ProbeStatus = (typeof PROBE_STATUSES)[number] | "not_measurable";

/** `roundTrip(address,address,address,uint24,uint256)` */
export const ROUND_TRIP_SELECTOR = "0xc21869a7";

export type RoundTripProbe = {
  readonly size: RoundTripSize;
  readonly amountIn: bigint | null;
  readonly status: ProbeStatus;
  readonly bought: bigint | null;
  readonly soldBack: bigint | null;
  /** (amountIn − soldBack) / amountIn in bp, rounded toward zero; the whole amount when nothing arrived. null: not measured. */
  readonly lossBps: number | null;
  /** true when the sell (or the approval it needs) reverted; false when it went through; null when it was never tried. */
  readonly sellReverted: boolean | null;
};

export type ProbeTarget = {
  readonly pool: Address;
  /** SwapRouter02. */
  readonly router: Address;
  readonly wrapped: Address;
  /** The pool's other token, the one bought and sold back. */
  readonly token: Address;
  /** Which of the pool's tokens is the wrapped coin. */
  readonly wrappedIndex: 0 | 1;
};

/** A random 16-byte nonce for one step's probe addresses, as 32 hex digits. */
export function newProbeNonce(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A fresh address nobody holds a key for (`freshProbeAddress`, plus a nonce): fixed per pool, block and nonce, so a
 * probe can be replayed from the nonce, and not known before the step picks the nonce.
 */
export function freshProbeAddress(keccak: Keccak256, pool: string, block: number, role: "fresh" | "probe", nonce: string): Address {
  if (!/^[0-9a-f]{32}$/u.test(nonce)) throw new Error(`probe nonce ${nonce} is not 32 lowercase hex digits`);
  const seed = `despell-pool-probe-${role}:${pool.toLowerCase()}:${block}:${nonce}`;
  const bytes = [...new TextEncoder().encode(seed)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const hash = keccak(`0x${bytes}`);
  return `0x${hash.slice(-40).toLowerCase()}`;
}

/** The three amounts: shares of the wrapped coin the pool holds. An amount that rounds to 0 is null (not measured). */
export function roundTripAmounts(live: Pick<PoolLiveReading, "reservesRaw">, wrappedIndex: 0 | 1): Readonly<Record<RoundTripSize, bigint | null>> {
  const reserve = live.reservesRaw ? BigInt(live.reservesRaw[wrappedIndex]) : null;
  const of = (size: RoundTripSize) => {
    if (reserve === null) return null;
    const amount = (reserve * ROUND_TRIP_SIZE_BPS[size]) / 10_000n;
    return amount > 0n ? amount : null;
  };
  return { small: of("small"), mid: of("mid"), large: of("large") };
}

export function lossBpsOf(amountIn: bigint, soldBack: bigint): number {
  return Number(((amountIn - soldBack) * 10_000n) / amountIn);
}

/** The calldata RoundTripProbe.roundTrip takes. */
export function roundTripCalldata(target: ProbeTarget, fee: number, amountIn: bigint): Hex {
  return `${ROUND_TRIP_SELECTOR}${abiWord(target.router)}${abiWord(target.wrapped)}${abiWord(target.token)}${abiWord(BigInt(fee))}${abiWord(amountIn)}`;
}

/** One probe's answer, from the returned (status, bought, soldBack) words. */
export function probeFromResult(size: RoundTripSize, amountIn: bigint, result: Hex | null): RoundTripProbe {
  const unmeasured: RoundTripProbe = { size, amountIn, status: "not_measurable", bought: null, soldBack: null, lossBps: null, sellReverted: null };
  const [code, bought, soldBack] = [wordOf(result, 0), wordOf(result, 1), wordOf(result, 2)];
  if (code === null || bought === null || soldBack === null || code >= BigInt(PROBE_STATUSES.length)) return unmeasured;
  const status = PROBE_STATUSES[Number(code)]!;
  switch (status) {
    case "ok":
      return { size, amountIn, status, bought, soldBack, lossBps: lossBpsOf(amountIn, soldBack), sellReverted: false };
    case "nothing_arrived":
      // Paid and got nothing to sell back: the whole amount is lost. The sell was never tried.
      return { size, amountIn, status, bought: 0n, soldBack: 0n, lossBps: 10_000, sellReverted: null };
    case "approve_failed":
    case "sell_reverted":
      return { size, amountIn, status, bought, soldBack: null, lossBps: null, sellReverted: true };
    case "buy_reverted":
      return { ...unmeasured, status };
  }
}

/** The three round trips at `block`, from addresses made with `nonce`. A reverted call is not measured; a failed RPC throws RpcUnavailable. */
export async function runRoundTrips(
  rpc: JsonRpc,
  keccak: Keccak256,
  target: ProbeTarget,
  live: PoolLiveReading,
  block: number,
  nonce: string,
): Promise<readonly RoundTripProbe[]> {
  const amounts = roundTripAmounts(live, target.wrappedIndex);
  const fee = live.feeRaw !== null && live.feeRaw !== "none" ? Number(live.feeRaw) : null;
  const probe = freshProbeAddress(keccak, target.pool, block, "probe", nonce);
  const from = freshProbeAddress(keccak, target.pool, block, "fresh", nonce);
  const tag = toHexQuantity(block);
  return Promise.all(
    ROUND_TRIP_SIZES.map(async (size): Promise<RoundTripProbe> => {
      const amountIn = amounts[size];
      if (amountIn === null || fee === null) {
        return { size, amountIn, status: "not_measurable", bought: null, soldBack: null, lossBps: null, sellReverted: null };
      }
      const result = await callOrNull(
        rpc,
        {
          from,
          to: probe,
          data: roundTripCalldata(target, fee, amountIn),
          gas: toHexQuantity(PROBE_CALL_GAS),
          gasPrice: toHexQuantity(PROBE_GAS_PRICE_WEI),
        },
        tag,
        {
          [probe]: { code: ROUND_TRIP_PROBE_RUNTIME, balance: toHexQuantity(amountIn + PROBE_HEADROOM_WEI) },
          [from]: { balance: toHexQuantity(PROBE_HEADROOM_WEI) },
        },
      );
      return probeFromResult(size, amountIn, result);
    }),
  );
}

/**
 * What the change detector reads (`poolRoundTripReadingFrom`): the worst loss among the sizes measured and whether
 * any sell reverted. A high loss or a revert seen on a partial reading is still reported.
 */
export function roundTripReadingFrom(probes: readonly RoundTripProbe[]): RoundTripReading {
  const losses = probes.flatMap((probe) => (probe.lossBps === null ? [] : [probe.lossBps]));
  const sells = probes.flatMap((probe) => (probe.sellReverted === null ? [] : [probe.sellReverted]));
  return {
    lossBps: losses.length > 0 ? Math.max(...losses) : null,
    sellReverted: sells.length > 0 ? sells.some(Boolean) : null,
  };
}

/**
 * The numbers an opening move may rely on (`poolOpeningRoundTripFrom`): only when all three sizes were measured.
 * Otherwise the loss is unknown, and only a seen revert is kept (it closes, it never opens).
 */
export function openingRoundTripFrom(probes: readonly RoundTripProbe[]): RoundTripReading {
  const seen = roundTripReadingFrom(probes);
  const complete = ROUND_TRIP_SIZES.every((size) => probes.some((probe) => probe.size === size && probe.lossBps !== null));
  if (!complete) return { lossBps: null, sellReverted: seen.sellReverted === true ? true : null };
  return seen;
}
