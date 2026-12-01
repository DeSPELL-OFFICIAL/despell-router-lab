/*
  Calls to BestExecutionEscrow (contracts/src/BestExecutionEscrow.sol) that the
  person's wallet sends. The app only builds the calldata; it holds no key.

    settle(verdict, buyerSignature)                                  settlement network: splits the fee
    record(verdict, buyerSignature, settlementNetwork, settlementTx) HashKey Chain: writes the verdict and TCA, moves nothing
*/

import { decodeEventLog, encodeFunctionData, getAddress, isAddress, isAddressEqual, type Address, type Hex } from "viem";
import { rpcCall, type RpcOptions } from "./rpc.ts";
import { verdictMessage, type VerdictMessageJson } from "./verdict.ts";

const TCA_COMPONENTS = [
  { name: "chainId", type: "uint256" },
  { name: "blockNumber", type: "uint256" },
  { name: "routeHash", type: "bytes32" },
  { name: "bestRouteHash", type: "bytes32" },
  { name: "routeOut", type: "uint256" },
  { name: "bestOut", type: "uint256" },
  { name: "diffBps", type: "int32" },
] as const;

const VERDICT_INPUT = {
  name: "verdict",
  type: "tuple",
  components: [
    { name: "orderId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "promiseHash", type: "bytes32" },
    { name: "settlementChainId", type: "uint256" },
    { name: "escrow", type: "address" },
    { name: "kind", type: "uint8" },
    { name: "sellerShareBps", type: "uint16" },
    { name: "tca", type: "tuple", components: TCA_COMPONENTS },
  ],
} as const;

export const ESCROW_ABI = [
  {
    type: "function",
    name: "settle",
    stateMutability: "nonpayable",
    inputs: [VERDICT_INPUT, { name: "buyerSignature", type: "bytes" }],
    outputs: [],
  },
  {
    type: "function",
    name: "record",
    stateMutability: "nonpayable",
    inputs: [VERDICT_INPUT, { name: "buyerSignature", type: "bytes" }, { name: "settlementNetwork", type: "string" }, { name: "settlementTx", type: "bytes32" }],
    outputs: [],
  },
  { type: "function", name: "TOKEN", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "REGISTRAR", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "verdictDigest", stateMutability: "view", inputs: [VERDICT_INPUT], outputs: [{ name: "", type: "bytes32" }] },
  {
    type: "event",
    name: "Settled",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "buyer", type: "address", indexed: true },
      { name: "seller", type: "address", indexed: true },
      { name: "kind", type: "uint8", indexed: false },
      { name: "sellerShareBps", type: "uint16", indexed: false },
      { name: "sellerAmount", type: "uint256", indexed: false },
      { name: "buyerAmount", type: "uint256", indexed: false },
    ],
  },
] as const;

export type TxRequest = { readonly to: Address; readonly data: Hex; readonly value: "0" };

export function settleTx(escrow: Address, verdict: VerdictMessageJson, signature: Hex): TxRequest {
  return { to: getAddress(escrow), data: encodeFunctionData({ abi: ESCROW_ABI, functionName: "settle", args: [verdictMessage(verdict), signature] }), value: "0" };
}

export function recordTx(escrow: Address, verdict: VerdictMessageJson, signature: Hex, settlementNetwork: string, settlementTx: Hex): TxRequest {
  return {
    to: getAddress(escrow),
    data: encodeFunctionData({ abi: ESCROW_ABI, functionName: "record", args: [verdictMessage(verdict), signature, settlementNetwork, settlementTx] }),
    value: "0",
  };
}

/** `unknown`: the chain could not be read, so nothing is said about the contract. */
export type Deployment =
  | { readonly status: "deployed"; readonly token: Address; readonly decimals: number }
  | { readonly status: "not_deployed"; readonly reason: string }
  | { readonly status: "unknown"; readonly reason: string };

const DECIMALS_SELECTOR = "0x313ce567";

/**
  Whether `escrow` has code on that chain and answers TOKEN(), and that token's decimals(). Never throws. Not deployed
  is said only of no address, of an address read to hold no code, or of code that answers those calls with something
  else. A chain that cannot be read, or an RPC of another chain, is `unknown`.
*/
export async function readDeployment(rpc: RpcOptions | null, escrow: Address | null, expectChainId: number): Promise<Deployment> {
  if (!escrow) return { status: "not_deployed", reason: "no address configured" };
  if (!rpc) return { status: "unknown", reason: "no RPC configured" };
  try {
    const chain = await rpcCall<string>(rpc, "eth_chainId", []);
    if (typeof chain !== "string" || BigInt(chain) !== BigInt(expectChainId)) return { status: "unknown", reason: "RPC is on another chain" };
    const code = await rpcCall<string>(rpc, "eth_getCode", [getAddress(escrow), "latest"]);
    if (typeof code !== "string" || !/^0x([0-9a-fA-F]{2})*$/u.test(code)) return { status: "unknown", reason: "the RPC gave no code answer" };
    if (code === "0x") return { status: "not_deployed", reason: "no code at the address" };
    const token = await rpcCall<string>(rpc, "eth_call", [{ to: getAddress(escrow), data: encodeFunctionData({ abi: ESCROW_ABI, functionName: "TOKEN" }) }, "latest"]);
    if (typeof token !== "string" || !/^0x0{24}[0-9a-fA-F]{40}$/u.test(token)) return { status: "not_deployed", reason: "TOKEN() did not answer" };
    const tokenAddress = getAddress(`0x${token.slice(26)}`);
    const decimals = await rpcCall<string>(rpc, "eth_call", [{ to: tokenAddress, data: DECIMALS_SELECTOR }, "latest"]);
    if (typeof decimals !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(decimals) || BigInt(decimals) < 2n || BigInt(decimals) > 36n) {
      return { status: "not_deployed", reason: "the escrow token's decimals() did not answer" };
    }
    return { status: "deployed", token: tokenAddress, decimals: Number(BigInt(decimals)) };
  } catch {
    return { status: "unknown", reason: "RPC did not answer" };
  }
}

/** Why a settlement transaction does not count (yet), in our words. */
export const SETTLEMENT_REASONS = {
  unread: "The settlement network could not be read, so this settlement is not confirmed yet.",
  pending: "The settlement network does not show this transaction yet.",
  failed: "That transaction failed on the settlement network.",
  other: "That transaction is not this verdict's settlement.",
} as const;

export type SettlementCheck = { readonly ok: true } | { readonly ok: false; readonly reason: keyof typeof SETTLEMENT_REASONS };

/**
  Is `tx` the settlement of this verdict? Read from the settlement network, never taken from the caller: a successful
  transaction sent to the verdict's escrow, in which that escrow emitted `Settled` for the verdict's order, buyer, kind
  and share. Never throws.
*/
export async function checkSettlement(rpc: RpcOptions | null, tx: Hex, verdict: VerdictMessageJson): Promise<SettlementCheck> {
  if (!rpc) return { ok: false, reason: "unread" };
  let receipt: unknown;
  try {
    const chain = await rpcCall<string>(rpc, "eth_chainId", []);
    if (BigInt(chain) !== BigInt(verdict.settlementChainId)) return { ok: false, reason: "unread" };
    receipt = await rpcCall(rpc, "eth_getTransactionReceipt", [tx]);
  } catch {
    return { ok: false, reason: "unread" };
  }
  if (receipt === null) return { ok: false, reason: "pending" };
  const r = receipt as { transactionHash?: unknown; status?: unknown; to?: unknown; logs?: unknown };
  if (typeof r !== "object" || typeof r.transactionHash !== "string" || r.transactionHash.toLowerCase() !== tx.toLowerCase()) return { ok: false, reason: "unread" };
  if (r.status !== "0x1" && r.status !== "0x0") return { ok: false, reason: "unread" };
  if (!sameAddress(r.to, verdict.escrow)) return { ok: false, reason: "other" };
  if (r.status === "0x0") return { ok: false, reason: "failed" };
  return Array.isArray(r.logs) && r.logs.some((log) => isSettledLog(log, verdict)) ? { ok: true } : { ok: false, reason: "other" };
}

function sameAddress(a: unknown, b: Address): boolean {
  return typeof a === "string" && isAddress(a, { strict: false }) && isAddressEqual(a, b);
}

function isSettledLog(raw: unknown, verdict: VerdictMessageJson): boolean {
  const log = raw as { address?: unknown; topics?: unknown; data?: unknown } | null;
  if (!log || typeof log !== "object" || !sameAddress(log.address, verdict.escrow)) return false;
  try {
    const { eventName, args } = decodeEventLog({ abi: ESCROW_ABI, topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex });
    return (
      eventName === "Settled" &&
      args.orderId.toLowerCase() === verdict.orderId.toLowerCase() &&
      isAddressEqual(args.buyer, verdict.buyer) &&
      args.kind === verdict.kind &&
      args.sellerShareBps === verdict.sellerShareBps
    );
  } catch {
    return false;
  }
}
