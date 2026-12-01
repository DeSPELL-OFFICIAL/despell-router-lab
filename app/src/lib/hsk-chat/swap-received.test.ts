import { describe, expect, it } from "vitest";
import receipts from "@/lib/hsk-proof/fixtures/receipts.json";
import { swapReceived } from "./swap-received";
import type { Hex } from "./types";

/*
  What a swap gave, read from its own receipt. The receipts are real ones, read
  from Base: one swap through LI.FI, one through KyberSwap, two through Uniswap v3.
*/

type Real = { status: string; transactionHash: Hex; from: Hex; logs: { address: Hex; topics: Hex[]; data: Hex }[] };
const WALLET = "0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee" as Hex;
const LIFI = "0x56d94e972ae42e3ba5bd85fd5a0c8f5d4638536b019f3ec72817d22366864277" as Hex;
const kyberHash = "0xa55b59e0582152bb48454cbd274ce9849ebace3cdcec3ad1d0091eb0e6befafc" as Hex;
const uniswapHash = "0xffd6bb142c6e49fda4893ebcee585b4592dd7cca65e2b1468843fc073d94422d" as Hex;
const all = receipts as unknown as Record<string, Real>;
/** As viem's client gives a receipt: the status in words. */
const viemReceipt = (hash: Hex, over: Partial<Record<"status" | "transactionHash" | "logs", unknown>> = {}) => ({ ...all[hash], status: all[hash].status === "0x1" ? "success" : "reverted", ...over }) as never;

describe("what a swap gave, from its receipt", () => {
  it("is the WETH that reached the wallet", () => {
    expect(swapReceived(viemReceipt(LIFI), LIFI, WALLET)).toBe(1_174_294_197_854_407n);
    expect(swapReceived(viemReceipt(kyberHash), kyberHash, WALLET)).toBe(1_173_939_430_058_055n);
    expect(swapReceived(viemReceipt(uniswapHash), uniswapHash, WALLET)).toBe(2_420_037_361_726_976n);
  });

  it("counts what came in less what went out, and only WETH", () => {
    const real = all[LIFI];
    const toWallet = real.logs.filter((l) => l.address.toLowerCase() === "0x4200000000000000000000000000000000000006" && l.topics[2]?.endsWith(WALLET.slice(2).toLowerCase()));
    expect(toWallet).toHaveLength(1);
    const back = { ...toWallet[0], topics: [toWallet[0].topics[0], toWallet[0].topics[2], toWallet[0].topics[1]] as Hex[], data: `0x${(1000n).toString(16).padStart(64, "0")}` as Hex };
    expect(swapReceived(viemReceipt(LIFI, { logs: [...real.logs, back] }), LIFI, WALLET)).toBe(1_174_294_197_853_407n);
    // The same event from another token, or an approval, is not the output.
    const usdc = real.logs.map((l) => ({ ...l, address: l.address === toWallet[0].address ? ("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as Hex) : l.address }));
    expect(swapReceived(viemReceipt(LIFI, { logs: usdc }), LIFI, WALLET)).toBeNull();
  });

  it("is unknown where the receipt does not show it", () => {
    const other = "0x00000000000000000000000000000000000000aa" as Hex;
    expect(swapReceived(viemReceipt(LIFI), LIFI, other)).toBeNull();
    expect(swapReceived(viemReceipt(LIFI, { status: "reverted" }), LIFI, WALLET)).toBeNull();
    // Another transaction mined in its place.
    expect(swapReceived(viemReceipt(LIFI), `0x${"12".repeat(32)}`, WALLET)).toBeNull();
    for (const logs of [[], undefined, null, "none", [null], [{}], [{ address: "0x4200000000000000000000000000000000000006", topics: ["0x12"], data: "0x" }]]) {
      expect(swapReceived(viemReceipt(LIFI, { logs }), LIFI, WALLET), String(logs)).toBeNull();
    }
    expect(swapReceived(null as never, LIFI, WALLET)).toBeNull();
    // As much out as in: nothing was received.
    const back = all[LIFI].logs.filter((l) => l.topics[2]?.endsWith(WALLET.slice(2).toLowerCase())).map((l) => ({ ...l, topics: [l.topics[0], l.topics[2], l.topics[1]] as Hex[] }));
    expect(swapReceived(viemReceipt(LIFI, { logs: [...all[LIFI].logs, ...back] }), LIFI, WALLET)).toBeNull();
  });
});
