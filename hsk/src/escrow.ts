/*
  Calls to BestExecutionEscrow (contracts/src/BestExecutionEscrow.sol) that the
  person's wallet sends. The app only builds the calldata; it holds no key.

    settle(verdict, buyerSignature)                                  settlement network: splits the fee
    record(verdict, buyerSignature, settlementNetwork, settlementTx) HashKey Chain: writes the verdict and TCA, moves nothing
*/

import { encodeFunctionData, getAddress, type Address, type Hex } from "viem";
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

export type Deployment =
  | { readonly status: "deployed"; readonly token: Address; readonly decimals: number }
  | { readonly status: "not_deployed"; readonly reason: string };

const DECIMALS_SELECTOR = "0x313ce567";

/** Whether `escrow` has code on that chain and answers TOKEN(), and that token's decimals(). Never throws. */
export async function readDeployment(rpc: RpcOptions, escrow: Address | null, expectChainId: number): Promise<Deployment> {
  if (!escrow) return { status: "not_deployed", reason: "no address configured" };
  try {
    const chain = await rpcCall<string>(rpc, "eth_chainId", []);
    if (typeof chain !== "string" || BigInt(chain) !== BigInt(expectChainId)) return { status: "not_deployed", reason: "RPC is on another chain" };
    const code = await rpcCall<string>(rpc, "eth_getCode", [getAddress(escrow), "latest"]);
    if (typeof code !== "string" || code === "0x" || code.length < 4) return { status: "not_deployed", reason: "no code at the address" };
    const token = await rpcCall<string>(rpc, "eth_call", [{ to: getAddress(escrow), data: encodeFunctionData({ abi: ESCROW_ABI, functionName: "TOKEN" }) }, "latest"]);
    if (typeof token !== "string" || !/^0x0{24}[0-9a-fA-F]{40}$/u.test(token)) return { status: "not_deployed", reason: "TOKEN() did not answer" };
    const tokenAddress = getAddress(`0x${token.slice(26)}`);
    const decimals = await rpcCall<string>(rpc, "eth_call", [{ to: tokenAddress, data: DECIMALS_SELECTOR }, "latest"]);
    if (typeof decimals !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(decimals) || BigInt(decimals) < 2n || BigInt(decimals) > 36n) {
      return { status: "not_deployed", reason: "the escrow token's decimals() did not answer" };
    }
    return { status: "deployed", token: tokenAddress, decimals: Number(BigInt(decimals)) };
  } catch {
    return { status: "not_deployed", reason: "RPC did not answer" };
  }
}
