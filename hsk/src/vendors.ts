/*
  Route calldata from public swap APIs that need no key: LI.FI, KyberSwap and
  OpenOcean. The sellers and the buyer each call them on their own, at the same
  moment; the buyer never takes a route from a seller's list.

  Nothing a vendor returns is trusted: the target must be an address, the
  calldata hex within 12 KB, the value and quoted output decimal. A vendor that
  fails any check is dropped and its reason kept. The quoted output is a hint for
  the card only; the same-block simulation decides the ranking.

  Vendor calldata is built against "now", and measured at block N a little
  earlier, so the slippage limit is set wide (1%). Only the vendor's own minimum
  output changes with it; what the simulation receives does not. A route still
  caught by its minimum shows as reverted.

  The Uniswap v3 direct routes are calldata we build ourselves (SwapRouter02
  exactInputSingle) through one fee tier's pool. The demo seller adds them so it
  has slightly worse and clearly worse routes to sell in the partial and bad scenes.
*/

import { encodeFunctionData, getAddress, isAddress, type Address, type Hex } from "viem";
import type { Fetch } from "./rpc.ts";

export type Vendor = "LI.FI" | "KyberSwap" | "OpenOcean" | "Uniswap v3";
export const QUOTE_VENDORS = ["LI.FI", "KyberSwap", "OpenOcean"] as const satisfies readonly Vendor[];

export type RouteCandidate = {
  /** Unique within one comparison, e.g. "buyer_lifi". */
  readonly label: string;
  readonly vendor: Vendor;
  /** Shown on the card, e.g. "Uniswap v3 0.3% pool". */
  readonly name: string;
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
  /** Approval target when it differs from `to`. */
  readonly spender?: Address;
  /** What the vendor said the route gives (a hint; null for our own routes). */
  readonly quotedOut: bigint | null;
};

export type QuoteLeg = {
  readonly chainId: number;
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly sellAmount: bigint;
  /** Sender and recipient written into the calldata. */
  readonly taker: Address;
};

export type VendorFailure = { readonly vendor: Vendor; readonly reason: string };

export type VendorOptions = {
  readonly fetch?: Fetch;
  /** LI.FI API key (raises its keyless rate limit). Sent as x-lifi-api-key. */
  readonly lifiApiKey?: string;
  readonly timeoutMs?: number;
  /** Slippage limit written into vendor calldata, as a fraction. Default 0.01 (comparison); the swap card asks for less. */
  readonly slippage?: number;
};

const MAX_CALLDATA_BYTES = 12 * 1024;
const MAX_RESPONSE_CHARS = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 8_000;
const SLIPPAGE = 0.01;
const INTEGRATOR = "despell-router-lab";
const CHAIN_SLUG: Readonly<Record<number, string>> = { 8453: "base" };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function decimal(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\d{1,78}$/u.test(text) || /^0x[0-9a-fA-F]{1,64}$/u.test(text)) return BigInt(text);
  return null;
}

function hexData(value: unknown): Hex | null {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/u.test(value)) return null;
  return (value.length - 2) / 2 <= MAX_CALLDATA_BYTES ? (value.toLowerCase() as Hex) : null;
}

function addressOf(value: unknown): Address | null {
  return typeof value === "string" && isAddress(value, { strict: false }) ? getAddress(value) : null;
}

/**
  The contracts each vendor's calldata may call and be approved to, by chain. Read from the vendors' own answers on
  Base (2026-11-30): LI.FI's diamond, KyberSwap's MetaAggregationRouterV2, OpenOcean's exchange, and Uniswap's
  SwapRouter02 for our direct routes. A route to any other contract is dropped, so neither the comparison nor the
  swap card ever asks the wallet to approve or call an address a vendor answer made up.
*/
export const VENDOR_CONTRACTS: Readonly<Record<number, Readonly<Record<Vendor, readonly Address[]>>>> = {
  8453: {
    "LI.FI": ["0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"],
    KyberSwap: ["0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"],
    OpenOcean: ["0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"],
    "Uniswap v3": ["0x2626664c2603336E57B271c5C0b26F421741e481"],
  },
};

export function vendorContractAllowed(chainId: number, vendor: Vendor, address: Address): boolean {
  return (VENDOR_CONTRACTS[chainId]?.[vendor] ?? []).some((allowed) => allowed.toLowerCase() === address.toLowerCase());
}

/** Builds a candidate after checking every field, or returns null. */
export function checkedCandidate(input: {
  chainId: number;
  label: string;
  vendor: Vendor;
  name?: string;
  to: unknown;
  data: unknown;
  value: unknown;
  spender?: unknown;
  quotedOut: unknown;
}): RouteCandidate | null {
  const to = addressOf(input.to);
  const data = hexData(input.data);
  const value = decimal(input.value ?? "0");
  const quotedOut = decimal(input.quotedOut);
  const spender = input.spender === undefined || input.spender === null ? undefined : addressOf(input.spender);
  if (!to || !data || value === null || quotedOut === null || quotedOut === 0n || spender === null) return null;
  if (!vendorContractAllowed(input.chainId, input.vendor, to)) return null;
  if (spender && !vendorContractAllowed(input.chainId, input.vendor, spender)) return null;
  return {
    label: input.label,
    vendor: input.vendor,
    name: input.name ?? input.vendor,
    to,
    data,
    value,
    ...(spender && spender !== to ? { spender } : {}),
    quotedOut,
  };
}

/** LI.FI GET /v1/quote. */
export function parseLifi(chainId: number, label: string, body: unknown): RouteCandidate | null {
  const root = record(body);
  const tx = record(root?.transactionRequest);
  const estimate = record(root?.estimate);
  if (!tx || !estimate) return null;
  return checkedCandidate({ chainId, label, vendor: "LI.FI", to: tx.to, data: tx.data, value: tx.value ?? "0", spender: estimate.approvalAddress, quotedOut: estimate.toAmount });
}

/** KyberSwap POST route/build. Approval goes to the router. */
export function parseKyber(chainId: number, label: string, body: unknown): RouteCandidate | null {
  const root = record(body);
  const data = record(root?.data);
  if (!root || root.code !== 0 || !data) return null;
  return checkedCandidate({ chainId, label, vendor: "KyberSwap", to: data.routerAddress, data: data.data, value: data.transactionValue ?? "0", quotedOut: data.amountOut });
}

/** OpenOcean GET v4/<chain>/swap. Approval goes to the target contract. */
export function parseOpenOcean(chainId: number, label: string, body: unknown): RouteCandidate | null {
  const root = record(body);
  const data = record(root?.data);
  if (!root || Number(root.code) !== 200 || !data) return null;
  return checkedCandidate({ chainId, label, vendor: "OpenOcean", to: data.to, data: data.data, value: data.value ?? "0", quotedOut: data.outAmount });
}

async function getJson(url: string, options: VendorOptions, init: RequestInit = {}): Promise<unknown> {
  const response = await (options.fetch ?? fetch)(url, {
    ...init,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`http_${response.status}`);
  const text = await response.text();
  if (text.length > MAX_RESPONSE_CHARS) throw new Error("response_too_large");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("response_not_json");
  }
}

function slug(chainId: number): string {
  const name = CHAIN_SLUG[chainId];
  if (!name) throw new Error("unsupported_chain");
  return name;
}

export async function lifiRoute(leg: QuoteLeg, label: string, options: VendorOptions = {}): Promise<RouteCandidate> {
  const query = new URLSearchParams({
    fromChain: String(leg.chainId),
    toChain: String(leg.chainId),
    fromToken: leg.sellToken,
    toToken: leg.buyToken,
    fromAmount: leg.sellAmount.toString(),
    fromAddress: leg.taker,
    toAddress: leg.taker,
    slippage: String(options.slippage ?? SLIPPAGE),
    integrator: INTEGRATOR,
  });
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.lifiApiKey) headers["x-lifi-api-key"] = options.lifiApiKey;
  const candidate = parseLifi(leg.chainId, label, await getJson(`https://li.quest/v1/quote?${query}`, options, { headers }));
  if (!candidate) throw new Error("bad_response");
  return candidate;
}

export async function kyberRoute(leg: QuoteLeg, label: string, options: VendorOptions = {}): Promise<RouteCandidate> {
  const base = `https://aggregator-api.kyberswap.com/${slug(leg.chainId)}/api/v1`;
  const headers = { "x-client-id": INTEGRATOR, accept: "application/json" };
  const query = new URLSearchParams({ tokenIn: leg.sellToken, tokenOut: leg.buyToken, amountIn: leg.sellAmount.toString() });
  const routes = record(await getJson(`${base}/routes?${query}`, options, { headers }));
  const summary = record(record(routes?.data)?.routeSummary);
  if (!routes || routes.code !== 0 || !summary) throw new Error("bad_response");
  const built = await getJson(`${base}/route/build`, options, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ routeSummary: summary, sender: leg.taker, recipient: leg.taker, slippageTolerance: Math.round((options.slippage ?? SLIPPAGE) * 10_000) }),
  });
  const candidate = parseKyber(leg.chainId, label, built);
  if (!candidate) throw new Error("bad_response");
  return candidate;
}

export async function openOceanRoute(leg: QuoteLeg, label: string, options: VendorOptions = {}): Promise<RouteCandidate> {
  // gasPriceDecimals only affects OpenOcean's own route choice; gas is never ranked here. 0.01 gwei is usual on Base.
  const query = new URLSearchParams({
    inTokenAddress: leg.sellToken,
    outTokenAddress: leg.buyToken,
    amountDecimals: leg.sellAmount.toString(),
    gasPriceDecimals: "10000000",
    slippage: String((options.slippage ?? SLIPPAGE) * 100),
    account: leg.taker,
  });
  const candidate = parseOpenOcean(leg.chainId, label, await getJson(`https://open-api.openocean.finance/v4/${slug(leg.chainId)}/swap?${query}`, options));
  if (!candidate) throw new Error("bad_response");
  return candidate;
}

/** Base Uniswap v3 SwapRouter02. */
export const BASE_SWAP_ROUTER_02: Address = "0x2626664c2603336E57B271c5C0b26F421741e481";

const EXACT_INPUT_SINGLE = [
  {
    type: "function",
    name: "exactInputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
] as const;

export type UniswapFee = 500 | 3000 | 10000;

/** A route straight through one Uniswap v3 pool of the pair. `minOut` 0 is only for measuring; the swap card sets a real one. */
export function uniswapDirectRoute(leg: QuoteLeg, label: string, fee: UniswapFee, minOut = 0n): RouteCandidate {
  return {
    label,
    vendor: "Uniswap v3",
    name: `Uniswap v3 ${fee / 10_000}% pool`,
    to: BASE_SWAP_ROUTER_02,
    data: encodeFunctionData({
      abi: EXACT_INPUT_SINGLE,
      functionName: "exactInputSingle",
      args: [{ tokenIn: leg.sellToken, tokenOut: leg.buyToken, fee, recipient: leg.taker, amountIn: leg.sellAmount, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }],
    }),
    value: 0n,
    quotedOut: null,
  };
}

/** The fee tier of a route built by `uniswapDirectRoute`, read back from its name. */
export function uniswapFeeOf(name: string): UniswapFee | null {
  const match = /^Uniswap v3 (0\.05|0\.3|1)% pool$/u.exec(name);
  if (!match) return null;
  return match[1] === "0.05" ? 500 : match[1] === "0.3" ? 3000 : 10000;
}

export function vendorLabel(prefix: string, vendor: Vendor): string {
  return `${prefix}_${vendor.toLowerCase().replace(/[^a-z0-9]+/gu, "")}`;
}

const FETCHERS: Record<(typeof QUOTE_VENDORS)[number], typeof lifiRoute> = {
  "LI.FI": lifiRoute,
  KyberSwap: kyberRoute,
  OpenOcean: openOceanRoute,
};

export type QuoteResult = { readonly candidates: RouteCandidate[]; readonly failures: VendorFailure[] };

/** Asks the three vendors at once. Returns the routes that passed the checks, and why the others did not. */
export async function quoteVendors(leg: QuoteLeg, prefix: string, options: VendorOptions = {}, vendors: readonly (typeof QUOTE_VENDORS)[number][] = QUOTE_VENDORS): Promise<QuoteResult> {
  const settled = await Promise.allSettled(vendors.map((vendor) => FETCHERS[vendor](leg, vendorLabel(prefix, vendor), options)));
  const candidates: RouteCandidate[] = [];
  const failures: VendorFailure[] = [];
  settled.forEach((result, index) => {
    const vendor = vendors[index]!;
    if (result.status === "fulfilled") candidates.push(result.value);
    else failures.push({ vendor, reason: result.reason instanceof Error ? result.reason.message.slice(0, 80) : "failed" });
  });
  return { candidates, failures };
}

/** One vendor's route, for the swap card (the person's own address as taker). */
export function quoteOneVendor(vendor: (typeof QUOTE_VENDORS)[number], leg: QuoteLeg, label: string, options: VendorOptions = {}): Promise<RouteCandidate> {
  return FETCHERS[vendor](leg, label, options);
}
