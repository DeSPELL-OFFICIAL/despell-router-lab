import type { BuyQuote } from "@despell-lab/cmc";
import { encodeFunctionData, erc20Abi, getAddress, isAddressEqual, keccak256, stringToHex, type Address, type Hex } from "viem";
import type { Tx } from "@/lib/swap/plan";
import { buyChain } from "./chains";
import { QUOTE_TTL_MS } from "./limits";

/*
  One buy, as the transactions the wallet will be asked to sign: an approval
  of exactly the USDC amount to LI.FI's Diamond (skipped when the allowance
  already covers it, never raised above the amount), then LI.FI's swap.

  The quote comes from our server, which already checked it against the
  request (cmc/src/buy-quote.ts). The plan checks the parts that decide where
  funds go once more against this page's own table (chains.ts), so a wrong
  answer from the server cannot reach the wallet either.
*/

export type BuyStep = { kind: "approve" | "swap"; tx: Tx };

export type BuyPlan = {
  id: Hex;
  chainId: number;
  account: Address;
  usdc: Address;
  /** The chain's USDC decimals (6 on most chains, 18 on BNB Smart Chain). */
  usdcDecimals: number;
  token: { address: Address; symbol: string; decimals: number };
  spender: Address;
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
  /** Unix seconds: no transaction of this plan is sent after about a minute before this. */
  deadline: number;
  quoteId: string;
  steps: readonly BuyStep[];
};

/** What the wallet holds right now, read just before building the plan. */
export type BuyWallet = {
  account: Address;
  usdcBalance: bigint;
  /** USDC allowance from the account to LI.FI's Diamond. */
  allowance: bigint;
};

export class BuyPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuyPlanError";
  }
}

const UNITS_RE = /^\d+$/;
const units = (s: string, what: string) => {
  if (!UNITS_RE.test(s)) throw new BuyPlanError(`the quote has no ${what}`);
  return BigInt(s);
};

export function buildBuyPlan({ quote, wallet, quotedAtMs }: { quote: BuyQuote; wallet: BuyWallet; quotedAtMs: number }): BuyPlan {
  const chain = buyChain(quote.chainId);
  if (!chain) throw new BuyPlanError(`buying on chain ${quote.chainId} is not wired here`);
  if (!isAddressEqual(quote.account as Address, wallet.account)) throw new BuyPlanError("the quote is for another wallet");
  if (!isAddressEqual(quote.spender as Address, chain.spender) || !isAddressEqual(quote.tx.to as Address, chain.spender)) {
    throw new BuyPlanError("the quote calls a contract other than LI.FI's Diamond");
  }
  if (!isAddressEqual(quote.pay.address as Address, chain.usdc.address) || quote.pay.decimals !== chain.usdc.decimals) {
    throw new BuyPlanError("the quote does not pay with this chain's USDC");
  }
  if (quote.tx.value !== "0") throw new BuyPlanError("the quote asks for native coin");
  if (!/^0x[0-9a-fA-F]{8,}$/u.test(quote.tx.data)) throw new BuyPlanError("the quote has no call data");

  const amountIn = units(quote.pay.amount, "amount");
  const expectedOut = units(quote.receive.amount, "estimate");
  const minOut = units(quote.receive.minAmount, "minimum");
  if (amountIn <= BigInt(0) || minOut <= BigInt(0) || minOut > expectedOut) throw new BuyPlanError("the quote's amounts do not add up");
  if (wallet.usdcBalance < amountIn) throw new BuyPlanError("not enough USDC in this wallet for this amount");

  const steps: BuyStep[] = [];
  if (wallet.allowance < amountIn) {
    steps.push({
      kind: "approve",
      tx: { to: chain.usdc.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [chain.spender, amountIn] }), value: BigInt(0) },
    });
  }
  steps.push({ kind: "swap", tx: { to: chain.spender, data: quote.tx.data as Hex, value: BigInt(0) } });

  const token = { address: getAddress(quote.receive.address), symbol: quote.receive.symbol, decimals: quote.receive.decimals };
  const deadline = Math.floor((quotedAtMs + QUOTE_TTL_MS) / 1000);
  const id = keccak256(
    stringToHex(
      JSON.stringify({
        chainId: chain.id,
        account: wallet.account.toLowerCase(),
        quoteId: quote.id,
        deadline,
        steps: steps.map((s) => [s.kind, s.tx.to.toLowerCase(), s.tx.data.toLowerCase(), s.tx.value.toString()]),
      }),
    ),
  );
  return {
    id,
    chainId: chain.id,
    account: wallet.account,
    usdc: chain.usdc.address,
    usdcDecimals: chain.usdc.decimals,
    token,
    spender: chain.spender,
    amountIn,
    expectedOut,
    minOut,
    deadline,
    quoteId: quote.id,
    steps,
  };
}
