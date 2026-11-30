/*
  The promise fields the app sends to `POST /v1/orders`, read and checked.

  The seller (the promise's `seller`, the address the escrow pays) is not
  taken from the caller: the relay sets it to its router address. A caller
  that names a seller is refused rather than overridden, so a mistaken caller
  learns of it.
*/

import { getAddress, isAddress, isAddressEqual, isHex, size, type Address, type Hex } from "viem";
import { PROMISE_TOLERANCE_MAX_BPS } from "../src/constants.ts";
import type { RouterPromise } from "../src/promise.ts";

/** The promise must still be good for this long when the order opens: there must be time to pay before it lapses. */
export const PROMISE_MIN_REMAINING_SEC = 60;
/** And it may not run longer than a day. */
export const PROMISE_MAX_LIFETIME_SEC = 24 * 60 * 60;

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT64 = (1n << 64n) - 1n;

type Field<T> = { ok: true; value: T } | { ok: false; error: string };

function uintField(raw: unknown, name: string, max: bigint): Field<bigint> {
  const text = typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : raw;
  if (typeof text !== "string" || !/^[0-9]{1,78}$/u.test(text)) return { ok: false, error: `${name} must be a decimal integer string` };
  const value = BigInt(text);
  if (value > max) return { ok: false, error: `${name} is too large` };
  if (value === 0n) return { ok: false, error: `${name} must be greater than zero` };
  return { ok: true, value };
}

function addressField(raw: unknown, name: string): Field<Address> {
  if (typeof raw !== "string" || !isAddress(raw, { strict: false })) return { ok: false, error: `${name} must be an EVM address` };
  return { ok: true, value: getAddress(raw) };
}

export type PromiseParseResult = { ok: true; promise: RouterPromise } | { ok: false; error: string };

export function parsePromiseInput(raw: unknown, context: { seller: Address; nowSec: bigint }): PromiseParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "promise must be an object" };
  const input = raw as Record<string, unknown>;
  if ("seller" in input) return { ok: false, error: "seller is set by the relay (its router address), not by the caller" };

  const chainId = uintField(input.chainId, "chainId", MAX_UINT64);
  if (!chainId.ok) return chainId;
  const sellToken = addressField(input.sellToken, "sellToken");
  if (!sellToken.ok) return sellToken;
  const buyToken = addressField(input.buyToken, "buyToken");
  if (!buyToken.ok) return buyToken;
  if (isAddressEqual(sellToken.value, buyToken.value)) return { ok: false, error: "sellToken and buyToken must differ" };
  const sellAmount = uintField(input.sellAmount, "sellAmount", MAX_UINT256);
  if (!sellAmount.ok) return sellAmount;
  const blockNumber = uintField(input.blockNumber, "blockNumber", MAX_UINT64);
  if (!blockNumber.ok) return blockNumber;
  const promisedOut = uintField(input.promisedOut, "promisedOut", MAX_UINT256);
  if (!promisedOut.ok) return promisedOut;
  const toleranceBps = input.toleranceBps;
  if (typeof toleranceBps !== "number" || !Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > PROMISE_TOLERANCE_MAX_BPS) {
    return { ok: false, error: `toleranceBps must be an integer from 0 to ${PROMISE_TOLERANCE_MAX_BPS}` };
  }
  const expiresAt = uintField(input.expiresAt, "expiresAt", MAX_UINT64);
  if (!expiresAt.ok) return expiresAt;
  if (expiresAt.value < context.nowSec + BigInt(PROMISE_MIN_REMAINING_SEC)) {
    return { ok: false, error: `expiresAt must be at least ${PROMISE_MIN_REMAINING_SEC} seconds from now` };
  }
  if (expiresAt.value > context.nowSec + BigInt(PROMISE_MAX_LIFETIME_SEC)) {
    return { ok: false, error: `expiresAt must be at most ${PROMISE_MAX_LIFETIME_SEC} seconds from now` };
  }
  const routeHash = input.routeHash;
  if (typeof routeHash !== "string" || !isHex(routeHash, { strict: true }) || size(routeHash) !== 32) {
    return { ok: false, error: "routeHash must be a 32-byte hex value" };
  }
  return {
    ok: true,
    promise: {
      chainId: chainId.value,
      sellToken: sellToken.value,
      buyToken: buyToken.value,
      sellAmount: sellAmount.value,
      blockNumber: blockNumber.value,
      promisedOut: promisedOut.value,
      toleranceBps,
      expiresAt: expiresAt.value,
      seller: getAddress(context.seller),
      routeHash: routeHash.toLowerCase() as Hex,
    },
  };
}
