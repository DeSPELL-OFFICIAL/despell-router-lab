/*
  The seller router's best-execution promise.

  "At block `blockNumber` on `chainId`, selling `sellAmount` of `sellToken` for
  `buyToken` through the route `routeHash` gives at least `promisedOut`, and no
  route anyone could have used at that block gives more than `toleranceBps`
  better." The router signs it (EIP-712) with a key that lives only on the relay
  VM; this package only computes the digest and checks the signature.

  The type is the relay's, field for field: the relay signs exactly this struct,
  so the digest computed here must equal the one it signed. The route fee is not
  a field: it is the total of the HSP order, whose cart line carries this digest.
*/

import { getAddress, hashTypedData, isAddressEqual, isHex, recoverTypedDataAddress, size, type Address, type Hex } from "viem";

export const PROMISE_DOMAIN = { name: "DeSpellRouterPromise", version: "1" } as const;
export const PROMISE_PRIMARY_TYPE = "BestExecutionPromise";

export const PROMISE_TYPES = {
  BestExecutionPromise: [
    { name: "chainId", type: "uint256" },
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "blockNumber", type: "uint256" },
    { name: "promisedOut", type: "uint256" },
    { name: "toleranceBps", type: "uint16" },
    { name: "expiresAt", type: "uint64" },
    { name: "seller", type: "address" },
    { name: "routeHash", type: "bytes32" },
  ],
} as const;

export type RouterPromise = {
  readonly chainId: bigint;
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly sellAmount: bigint;
  readonly blockNumber: bigint;
  readonly promisedOut: bigint;
  readonly toleranceBps: number;
  /** Unix seconds. */
  readonly expiresAt: bigint;
  readonly seller: Address;
  readonly routeHash: Hex;
};

/** JSON form, as the relay sends and takes it: big numbers as decimal strings. */
export type RouterPromiseJson = {
  readonly chainId: string;
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly sellAmount: string;
  readonly blockNumber: string;
  readonly promisedOut: string;
  readonly toleranceBps: number;
  readonly expiresAt: string;
  readonly seller: Address;
  readonly routeHash: Hex;
};

export function promiseTypedData(promise: RouterPromise) {
  return { domain: PROMISE_DOMAIN, types: PROMISE_TYPES, primaryType: PROMISE_PRIMARY_TYPE, message: promise } as const;
}

/** The EIP-712 digest the router signs. The escrow order and the buyer's verdict name the promise by it. */
export function promiseHash(promise: RouterPromise): Hex {
  return hashTypedData(promiseTypedData(promise));
}

export function promiseToJson(promise: RouterPromise): RouterPromiseJson {
  return {
    chainId: promise.chainId.toString(),
    sellToken: promise.sellToken,
    buyToken: promise.buyToken,
    sellAmount: promise.sellAmount.toString(),
    blockNumber: promise.blockNumber.toString(),
    promisedOut: promise.promisedOut.toString(),
    toleranceBps: promise.toleranceBps,
    expiresAt: promise.expiresAt.toString(),
    seller: promise.seller,
    routeHash: promise.routeHash,
  };
}

const UINT = /^\d{1,78}$/u;

/** Reads a promise from JSON, or null if any field is missing or malformed. Never throws. */
export function promiseFromJson(value: unknown): RouterPromise | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const json = value as Record<string, unknown>;
  const uints = ["chainId", "sellAmount", "blockNumber", "promisedOut", "expiresAt"] as const;
  for (const key of uints) if (typeof json[key] !== "string" || !UINT.test(json[key] as string)) return null;
  for (const key of ["sellToken", "buyToken", "seller"] as const) {
    if (typeof json[key] !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(json[key] as string)) return null;
  }
  const tolerance = json.toleranceBps;
  if (typeof tolerance !== "number" || !Number.isInteger(tolerance) || tolerance < 0 || tolerance > 10_000) return null;
  const hash = json.routeHash;
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(hash)) return null;
  const expiresAt = BigInt(json.expiresAt as string);
  if (expiresAt >= 2n ** 64n) return null;
  return {
    chainId: BigInt(json.chainId as string),
    sellToken: getAddress(json.sellToken as string),
    buyToken: getAddress(json.buyToken as string),
    sellAmount: BigInt(json.sellAmount as string),
    blockNumber: BigInt(json.blockNumber as string),
    promisedOut: BigInt(json.promisedOut as string),
    toleranceBps: tolerance,
    expiresAt,
    seller: getAddress(json.seller as string),
    routeHash: hash.toLowerCase() as Hex,
  };
}

/** True only if `signature` is a 65-byte signature by `expectedSigner`, and that address is the promise's seller. */
export async function verifyPromiseSignature(promise: RouterPromise, signature: unknown, expectedSigner: Address): Promise<boolean> {
  if (typeof signature !== "string" || !isHex(signature, { strict: true }) || size(signature) !== 65) return false;
  if (!isAddressEqual(promise.seller, expectedSigner)) return false;
  try {
    const signer = await recoverTypedDataAddress({ ...promiseTypedData(promise), signature });
    return isAddressEqual(signer, expectedSigner);
  } catch {
    return false;
  }
}

/** The promise typed data with numbers as strings, for a card or an LLM tool result (bigint does not serialize). */
export function promiseTypedDataJson(promise: RouterPromise) {
  return { domain: PROMISE_DOMAIN, types: PROMISE_TYPES, primaryType: PROMISE_PRIMARY_TYPE, message: promiseToJson(promise) };
}
