/*
  The buyer's verdict, and the EIP-712 message the buyer signs for the escrow.

    sold route best (or short by 1-2 bps, the noise band)  -> buy      kind 0, sellerShareBps 10000
    sold route within tolerance                            -> partial  kind 1, 10000 + diffBps * 200, clamped to 1..9999
    sold route worse than tolerance, or reverted           -> refund   kind 2, sellerShareBps 0
    sold route gave less than promised (over 2 bps)        -> refund   whatever the comparison says (buyer.ts soldJudgement)

  The escrow does not judge the comparison (it cannot see Base); it checks only
  that the order's buyer signed. So this mapping is the buyer's own rule, and the
  card shows it with the numbers it came from. Amounts round the seller's share
  down and return the rest to the buyer, as the contract does.

  The domain has a name and version only. The same signature is used on the
  settlement network and on HashKey Chain; the message itself names where the
  money is split (settlementChainId, escrow), and the escrow refuses a verdict
  naming another chain or contract.
*/

import { hashTypedData, type Address, type Hex } from "viem";
import { NOISE_BAND_BPS, PARTIAL_SHARE_K } from "./constants.ts";
import type { RouteVerdict } from "./compare.ts";
import { TCA_TYPES, tcaFromJson, type TcaRecordJson } from "./tca.ts";

export type VerdictKind = "buy" | "partial" | "refund";
export const VERDICT_KIND_CODE: Readonly<Record<VerdictKind, 0 | 1 | 2>> = { buy: 0, partial: 1, refund: 2 };

export type SoldJudgement = { readonly verdict: RouteVerdict; readonly diffBps: number | null };

/** A shortfall of 1 or 2 bps counts as best. Returns the verdict the buyer acts on, and whether the band applied. */
export function applyNoiseBand(sold: SoldJudgement): { readonly verdict: RouteVerdict; readonly noiseBand: boolean } {
  const inBand =
    sold.diffBps !== null && sold.diffBps < 0 && sold.diffBps >= -NOISE_BAND_BPS && (sold.verdict === "within_tolerance" || sold.verdict === "worse");
  return inBand ? { verdict: "best", noiseBand: true } : { verdict: sold.verdict, noiseBand: false };
}

export function partialShareBps(diffBps: number, k = PARTIAL_SHARE_K): { share: number; clamped: boolean } {
  const raw = Math.trunc(10_000 + diffBps * k);
  return { share: Math.min(9_999, Math.max(1, raw)), clamped: raw < 1 };
}

export type VerdictDraft = {
  readonly kind: VerdictKind;
  readonly kindCode: 0 | 1 | 2;
  readonly sellerShareBps: number;
  /** The partial formula went below 1 and was raised to the contract's minimum. */
  readonly clamped: boolean;
  readonly sellerAmount: bigint;
  readonly buyerAmount: bigint;
};

export function verdictDraft(sold: SoldJudgement, feeRaw: bigint, k = PARTIAL_SHARE_K): VerdictDraft {
  let kind: VerdictKind = "refund";
  let share = 0;
  let clamped = false;
  if (sold.verdict === "best") {
    kind = "buy";
    share = 10_000;
  } else if (sold.verdict === "within_tolerance" && sold.diffBps !== null && sold.diffBps < 0) {
    kind = "partial";
    ({ share, clamped } = partialShareBps(sold.diffBps, k));
  }
  const sellerAmount = (feeRaw * BigInt(share)) / 10_000n;
  return { kind, kindCode: VERDICT_KIND_CODE[kind], sellerShareBps: share, clamped, sellerAmount, buyerAmount: feeRaw - sellerAmount };
}

export const VERDICT_DOMAIN = { name: "DeSpellBestExecution", version: "1" } as const;

export const VERDICT_TYPES = {
  Verdict: [
    { name: "orderId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "promiseHash", type: "bytes32" },
    { name: "settlementChainId", type: "uint256" },
    { name: "escrow", type: "address" },
    { name: "kind", type: "uint8" },
    { name: "sellerShareBps", type: "uint16" },
    { name: "tca", type: "TcaRecord" },
  ],
  ...TCA_TYPES,
} as const;

export type VerdictMessageJson = {
  readonly orderId: Hex;
  readonly buyer: Address;
  readonly promiseHash: Hex;
  readonly settlementChainId: string;
  readonly escrow: Address;
  readonly kind: 0 | 1 | 2;
  readonly sellerShareBps: number;
  readonly tca: TcaRecordJson;
};

export function verdictMessage(json: VerdictMessageJson) {
  return {
    orderId: json.orderId,
    buyer: json.buyer,
    promiseHash: json.promiseHash,
    settlementChainId: BigInt(json.settlementChainId),
    escrow: json.escrow,
    kind: json.kind,
    sellerShareBps: json.sellerShareBps,
    tca: tcaFromJson(json.tca),
  };
}

export function verdictTypedData(json: VerdictMessageJson) {
  return { domain: VERDICT_DOMAIN, types: VERDICT_TYPES, primaryType: "Verdict" as const, message: verdictMessage(json) };
}

/** The typed data as plain JSON for the wallet (`eth_signTypedData_v4`), numbers as decimal strings. */
export function verdictTypedDataJson(json: VerdictMessageJson) {
  return {
    domain: VERDICT_DOMAIN,
    types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }], ...VERDICT_TYPES },
    primaryType: "Verdict" as const,
    message: json,
  };
}

export function verdictDigest(json: VerdictMessageJson): Hex {
  return hashTypedData(verdictTypedData(json));
}
