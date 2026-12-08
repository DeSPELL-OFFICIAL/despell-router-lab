import { encodeAbiParameters, keccak256, toHex, type Address, type TransactionReceipt } from "viem";
import { describe, expect, it } from "vitest";
import { BASE_USDC, BUYER, NVDAC, QUOTE } from "./fixtures";
import { buildBuyPlan } from "./plan";
import { judgeBuySimulation, receivedFromReceipt, type AssetChange } from "./simulate";

const plan = buildBuyPlan({ quote: QUOTE, wallet: { account: BUYER, usdcBalance: BigInt(5_000_000), allowance: BigInt(0) }, quotedAtMs: 0 });
const ok = { status: "success" as const, gasUsed: BigInt(50_000) };
const change = (address: Address, diff: bigint, symbol?: string): AssetChange => ({ token: { address, symbol }, value: { diff } });
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as Address;

describe("judgeBuySimulation", () => {
  it("passes when exactly the USDC amount leaves and at least the minimum arrives", () => {
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC, BigInt(-1_000_000)), change(NVDAC, BigInt(656_177))])).toBeNull();
    // The asset tracer reports addresses in lower case.
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC.toLowerCase() as Address, BigInt(-1_000_000)), change(NVDAC.toLowerCase() as Address, BigInt(659_000))])).toBeNull();
    // A token that only arrives (a refund, dust) is not a reason to stop.
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC, BigInt(-1_000_000)), change(NVDAC, BigInt(656_177)), change("0x000000000000000000000000000000000000dEaD", BigInt(5))])).toBeNull();
  });

  it("stops on a revert, naming the step", () => {
    expect(judgeBuySimulation(plan, 0, [ok, { status: "failure", gasUsed: BigInt(0) }], [])).toMatch(/Step 2 of 2 \(swap\) would revert/);
    expect(judgeBuySimulation(plan, 1, [{ status: "failure", gasUsed: BigInt(0) }], [])).toMatch(/Step 2 of 2/);
    expect(judgeBuySimulation(plan, 0, [ok], [])).toMatch(/did not run every/);
  });

  it("stops when more or less USDC leaves than the card says, or too little arrives", () => {
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC, BigInt(-1_000_001)), change(NVDAC, BigInt(700_000))])).toMatch(/USDC units/);
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC, BigInt(-999_999)), change(NVDAC, BigInt(700_000))])).toMatch(/USDC units/);
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC, BigInt(-1_000_000)), change(NVDAC, BigInt(656_176))])).toMatch(/less NVDAc than the minimum/);
    expect(judgeBuySimulation(plan, 0, [ok, ok], [change(BASE_USDC, BigInt(-1_000_000))])).toMatch(/less NVDAc/);
  });

  it("stops when any other token or native coin leaves the wallet", () => {
    const good = [change(BASE_USDC, BigInt(-1_000_000)), change(NVDAC, BigInt(656_177))];
    expect(judgeBuySimulation(plan, 0, [ok, ok], [...good, change(NATIVE, BigInt(-1))])).toMatch(/native coin/);
    expect(judgeBuySimulation(plan, 0, [ok, ok], [...good, change("0x000000000000000000000000000000000000dEaD", BigInt(-1), "WETH")])).toMatch(/WETH/);
  });
});

describe("receivedFromReceipt", () => {
  const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)"));
  const topic = (a: Address) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as const;
  const log = (address: Address, from: Address, to: Address, value: bigint) => ({
    address,
    topics: [TRANSFER, topic(from), topic(to)] as [`0x${string}`, ...`0x${string}`[]],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });
  const receipt = (logs: ReturnType<typeof log>[]) => ({ logs }) as unknown as TransactionReceipt;
  const POOL = "0x00000000000000000000000000000000000000aa" as Address;

  it("sums the wrapper's transfers to the buyer, ignoring other tokens and other receivers", () => {
    expect(receivedFromReceipt(plan, receipt([log(BASE_USDC, BUYER, POOL, BigInt(1_000_000)), log(NVDAC, POOL, BUYER, BigInt(659_000)), log(NVDAC, POOL, POOL, BigInt(1))]))).toBe(BigInt(659_000));
    expect(receivedFromReceipt(plan, receipt([log(BASE_USDC, BUYER, POOL, BigInt(1_000_000))]))).toBeNull();
  });
});
