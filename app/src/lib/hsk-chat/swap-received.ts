import { decodeEventLog, isAddressEqual, parseAbi } from "viem";
import { BASE_WETH } from "./checks";
import type { Hex } from "./types";

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

/** What the card needs of a receipt, as viem's client gives it. */
export type SwapReceipt = { status: string; transactionHash: Hex; logs: unknown };

/**
 * The WETH a confirmed swap gave `account`, from the swap's own receipt: what reached it less what left it. Null where
 * the receipt does not show it: it is of another transaction (one mined in the swap's place), it failed, or its logs do
 * not read as such. Never a guess, so a card without it says what was expected, not what was received.
 */
export function swapReceived(receipt: SwapReceipt | null | undefined, hash: Hex, account: Hex): bigint | null {
  if (!receipt || receipt.status !== "success" || receipt.transactionHash?.toLowerCase() !== hash.toLowerCase() || !Array.isArray(receipt.logs)) return null;
  let net = 0n;
  for (const raw of receipt.logs as ({ address?: Hex; topics?: [Hex, ...Hex[]]; data?: Hex } | null)[]) {
    try {
      if (!raw?.address || !isAddressEqual(raw.address, BASE_WETH)) continue;
      const { args } = decodeEventLog({ abi: TRANSFER, topics: raw.topics!, data: raw.data! });
      if (isAddressEqual(args.to, account)) net += args.value;
      if (isAddressEqual(args.from, account)) net -= args.value;
    } catch {
      // Another event of the token.
    }
  }
  return net > 0n ? net : null;
}
