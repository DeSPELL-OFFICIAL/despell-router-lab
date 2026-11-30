/*
  The trade-cost record (TCA) of one sale: the sold route and the best route,
  both measured at the same block. It is an EIP-712 struct so the verdict can
  carry it and the escrow can hash it the same way (contracts/src/BestExecutionEscrow.sol).

    routeHash = keccak256(abi.encode(address to, keccak256(data), uint256 value))

  The same calldata sent to another contract, or with another value, is another route.
*/

import { encodeAbiParameters, getAddress, hashStruct, keccak256, type Address, type Hex } from "viem";

export type RouteCall = { readonly to: Address; readonly data: Hex; readonly value: bigint };

export function routeHash(call: RouteCall): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "uint256" }], [getAddress(call.to), keccak256(call.data), call.value]),
  );
}

export const TCA_TYPES = {
  TcaRecord: [
    { name: "chainId", type: "uint256" },
    { name: "blockNumber", type: "uint256" },
    { name: "routeHash", type: "bytes32" },
    { name: "bestRouteHash", type: "bytes32" },
    { name: "routeOut", type: "uint256" },
    { name: "bestOut", type: "uint256" },
    { name: "diffBps", type: "int32" },
  ],
} as const;

export type TcaRecord = {
  readonly chainId: bigint;
  readonly blockNumber: bigint;
  readonly routeHash: Hex;
  readonly bestRouteHash: Hex;
  readonly routeOut: bigint;
  readonly bestOut: bigint;
  readonly diffBps: number;
};

/** JSON form: big numbers as decimal strings. */
export type TcaRecordJson = {
  readonly chainId: string;
  readonly blockNumber: string;
  readonly routeHash: Hex;
  readonly bestRouteHash: Hex;
  readonly routeOut: string;
  readonly bestOut: string;
  readonly diffBps: number;
};

export function tcaStructHash(record: TcaRecord): Hex {
  return hashStruct({ data: record, primaryType: "TcaRecord", types: TCA_TYPES });
}

export function tcaToJson(record: TcaRecord): TcaRecordJson {
  return {
    chainId: record.chainId.toString(),
    blockNumber: record.blockNumber.toString(),
    routeHash: record.routeHash,
    bestRouteHash: record.bestRouteHash,
    routeOut: record.routeOut.toString(),
    bestOut: record.bestOut.toString(),
    diffBps: record.diffBps,
  };
}

export function tcaFromJson(json: TcaRecordJson): TcaRecord {
  return {
    chainId: BigInt(json.chainId),
    blockNumber: BigInt(json.blockNumber),
    routeHash: json.routeHash,
    bestRouteHash: json.bestRouteHash,
    routeOut: BigInt(json.routeOut),
    bestOut: BigInt(json.bestOut),
    diffBps: json.diffBps,
  };
}
