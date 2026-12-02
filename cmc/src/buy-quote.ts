// A LI.FI quote to actually buy one wrapper: USDC in, the wrapper out, on the
// same chain, for the buyer's own address. Unlike the ranking quotes
// (lifi.ts), this answer carries the transaction the buyer's wallet will be
// asked to send, so every field that decides where funds go is checked
// against what was asked for before anyone sees it. A mismatch is refused,
// never repaired.
//
// The app checks the transactions again by simulating them from the buyer's
// address before each signature (only the USDC amount may leave the wallet,
// and at least `minAmount` of the wrapper must arrive).
//
// Reference: https://docs.li.fi/api-reference/get-a-quote-for-a-token-transfer

import { USDC } from "./chains.ts";
import { fetchLifiQuote, LIFI_QUOTE_URL, parseLifiQuote, UnsupportedChainError, type LifiFetchOptions, type LifiQuoteResponse } from "./lifi.ts";

/**
 * LI.FI's Diamond on the chains the buy card serves: the only contract a buy
 * may approve or call. Source: `LiFiDiamond` in
 * https://github.com/lifinance/contracts/tree/main/deployments (mainnet, bsc,
 * arbitrum, base, xlayer .json), read 2026-12-03. LI.FI's docs say the address
 * differs on some networks, so a chain is added here only after reading its file.
 */
export const LIFI_DIAMOND: Readonly<Record<number, string>> = {
  1: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  56: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  8453: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  42161: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  196: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
};

/** Slippage asked of LI.FI, for the whole route (`slippageScope=route`): 0.5%. */
export const BUY_SLIPPAGE = 0.005;

export interface BuyQuoteRequest {
  chainId: number;
  /** The wrapper to receive. */
  tokenAddress: string;
  /** USDC to pay, in base units. */
  amount: string;
  /** The buyer: sender and receiver. */
  account: string;
}

export interface BuyToken {
  address: string;
  symbol: string;
  decimals: number;
}

export interface BuyQuote {
  chainId: number;
  account: string;
  pay: BuyToken & { amount: string };
  /** `amount` is LI.FI's estimate; `minAmount` is the floor the transaction enforces. */
  receive: BuyToken & { amount: string; minAmount: string };
  /** LI.FI's Diamond: the approval's spender and the swap's target. */
  spender: string;
  /** The swap transaction, as LI.FI built it for `account`. `value` is always "0". */
  tx: { to: string; data: string; value: "0" };
  /** Which DEX or aggregator LI.FI picked (key, and display name when given). */
  tool: string;
  toolName: string;
  gasUsd: number;
  /** Fees already taken out of `receive.amount`. */
  feeUsd: number;
  /** Fees paid on top of `pay.amount` (a simulation would show them leaving the wallet). */
  extraFeeUsd: number;
  /** LI.FI's step id. */
  id: string;
}

/** LI.FI answered, but not with the trade that was asked for. */
export class BuyQuoteMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuyQuoteMismatchError";
  }
}

interface LifiToken {
  address?: string;
  symbol?: string;
  decimals?: number;
  chainId?: number;
}

/** The fields of a /v1/quote answer this file reads, on top of the ranking ones. */
export interface LifiBuyQuoteResponse extends LifiQuoteResponse {
  id?: string;
  toolDetails?: { name?: string };
  action?: {
    fromChainId?: number;
    toChainId?: number;
    fromToken?: LifiToken;
    toToken?: LifiToken;
    fromAmount?: string;
    fromAddress?: string;
    toAddress?: string;
  };
  estimate?: LifiQuoteResponse["estimate"] & {
    approvalAddress?: string;
    fromAmount?: string;
    toAmountMin?: string;
  };
  transactionRequest?: { to?: string; from?: string; chainId?: number; value?: string; data?: string };
  routeSlippage?: { scope?: string; minimumToAmount?: string; toChainId?: number; toTokenAddress?: string; toAddress?: string };
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const UNITS_RE = /^\d+$/;
const same = (a: string | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** "0", "0x0", "0x00…" or missing: no native value. Anything else is refused. */
function isZeroValue(v: string | undefined): boolean {
  if (v === undefined) return true;
  return /^0x0*$/i.test(v) || /^0+$/.test(v);
}

/**
 * Checks a LI.FI quote against the request and returns the buy it describes.
 * Throws BuyQuoteMismatchError when any field that decides where funds go or
 * how much arrives differs from what was asked.
 */
export function parseBuyQuote(body: LifiBuyQuoteResponse, req: BuyQuoteRequest): BuyQuote {
  const pay = USDC[req.chainId];
  const diamond = LIFI_DIAMOND[req.chainId];
  if (!pay || !diamond) throw new UnsupportedChainError(`buying is not wired for chain ${req.chainId}`);
  const wrong = (what: string) => new BuyQuoteMismatchError(`LI.FI's quote ${what}`);

  const a = body.action ?? {};
  const e = body.estimate ?? {};
  const tx = body.transactionRequest;
  const rs = body.routeSlippage;

  if (a.fromChainId !== req.chainId || a.toChainId !== req.chainId) throw wrong("is not on the requested chain");
  if (!same(a.fromToken?.address, pay.address)) throw wrong("does not pay with USDC");
  if (!same(a.toToken?.address, req.tokenAddress)) throw wrong("does not buy the requested token");
  if (a.fromAmount !== req.amount || (e.fromAmount !== undefined && e.fromAmount !== req.amount)) throw wrong("pays a different amount");
  if (!same(a.fromAddress, req.account)) throw wrong("is for another sender");
  if (a.toAddress !== undefined && !same(a.toAddress, req.account)) throw wrong("sends the tokens to another address");

  if (!tx) throw wrong("has no transaction");
  if (!same(tx.to, diamond)) throw wrong("calls a contract other than LI.FI's Diamond");
  if (!same(e.approvalAddress, diamond)) throw wrong("asks to approve a contract other than LI.FI's Diamond");
  if (!isZeroValue(tx.value)) throw wrong("asks for native coin as well");
  if (tx.chainId !== undefined && tx.chainId !== req.chainId) throw wrong("is built for another chain");
  if (tx.from !== undefined && !same(tx.from, req.account)) throw wrong("is built for another sender");
  if (typeof tx.data !== "string" || !/^0x[0-9a-fA-F]{8,}$/.test(tx.data) || tx.data.length % 2 !== 0) throw wrong("has no call data");

  const toAmount = e.toAmount;
  const toAmountMin = e.toAmountMin;
  if (!toAmount || !UNITS_RE.test(toAmount) || !toAmountMin || !UNITS_RE.test(toAmountMin)) throw wrong("has no amounts");
  if (BigInt(toAmountMin) <= BigInt(0) || BigInt(toAmountMin) > BigInt(toAmount)) throw wrong("has a minimum that is zero or above its estimate");

  // Asked with slippageScope=route: one floor, enforced by the transaction, for the buyer.
  if (!rs || rs.scope !== "route") throw wrong("has no route-wide minimum");
  if (rs.minimumToAmount !== toAmountMin) throw wrong("states two different minimums");
  if (!same(rs.toAddress, req.account) || !same(rs.toTokenAddress, req.tokenAddress) || rs.toChainId !== req.chainId) {
    throw wrong("protects a different delivery than the one asked for");
  }

  const toToken = a.toToken!;
  const decimals = toToken.decimals;
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw wrong("has no token decimals");
  const fromDecimals = a.fromToken?.decimals;
  if (fromDecimals !== pay.decimals) throw wrong("states other USDC decimals");

  // Costs read the same way as the ranking quotes (missing costs are refused there too).
  const costs = parseLifiQuote(body);

  return {
    chainId: req.chainId,
    account: req.account,
    pay: { address: pay.address, symbol: a.fromToken?.symbol || "USDC", decimals: pay.decimals, amount: req.amount },
    receive: { address: req.tokenAddress, symbol: toToken.symbol || "token", decimals, amount: toAmount, minAmount: toAmountMin },
    spender: diamond,
    tx: { to: diamond, data: tx.data, value: "0" },
    tool: costs.tool,
    toolName: body.toolDetails?.name || costs.tool,
    gasUsd: costs.gasUsd,
    feeUsd: costs.feeUsd,
    extraFeeUsd: costs.extraFeeUsd,
    id: typeof body.id === "string" ? body.id : "",
  };
}

export type BuyQuoter = (req: BuyQuoteRequest) => Promise<BuyQuote>;

/** Asks LI.FI for a buy quote and checks it (parseBuyQuote). */
export function createLifiBuyQuoter(options: LifiFetchOptions = {}): BuyQuoter {
  return async (req) => {
    const pay = USDC[req.chainId];
    if (!pay || !LIFI_DIAMOND[req.chainId]) throw new UnsupportedChainError(`buying is not wired for chain ${req.chainId}`);
    if (!ADDRESS_RE.test(req.account) || !ADDRESS_RE.test(req.tokenAddress)) throw new BuyQuoteMismatchError("not an address");
    if (!UNITS_RE.test(req.amount) || BigInt(req.amount) <= BigInt(0)) throw new BuyQuoteMismatchError("not an amount");
    const url = new URL(LIFI_QUOTE_URL);
    url.searchParams.set("fromChain", String(req.chainId));
    url.searchParams.set("toChain", String(req.chainId));
    url.searchParams.set("fromToken", pay.address);
    url.searchParams.set("toToken", req.tokenAddress);
    url.searchParams.set("fromAmount", req.amount);
    url.searchParams.set("fromAddress", req.account);
    url.searchParams.set("toAddress", req.account);
    url.searchParams.set("slippage", String(BUY_SLIPPAGE));
    url.searchParams.set("slippageScope", "route");
    return parseBuyQuote((await fetchLifiQuote(url, options)) as LifiBuyQuoteResponse, req);
  };
}
