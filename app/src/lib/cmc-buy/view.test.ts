import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import { canSign } from "@/components/sign-card/sign-card";
import { buyChain } from "./chains";
import { BUYER, QUOTE } from "./fixtures";
import { buildBuyPlan } from "./plan";
import type { BuyWalletRead } from "./read";
import type { BuySimulation } from "./simulate";
import { buyCardView, type BuyCardState } from "./view";

const chain = buyChain(8453)!;
const wallet: BuyWalletRead = { account: BUYER, usdcBalance: BigInt(5_000_000), allowance: BigInt(0), tokenBalance: BigInt(0), nativeBalance: BigInt(10) ** BigInt(15) };
const plan = buildBuyPlan({ quote: QUOTE, wallet, quotedAtMs: 0 });
const passed: BuySimulation = { ok: true, planId: plan.id, block: BigInt(100), usdcDelta: BigInt(-1_000_000), tokenDelta: BigInt(659_000), gas: BigInt(300_000), gasPrice: BigInt(10_000_000) };
const ready = { quote: QUOTE, referencePriceUsd: 151.5, minValueUsd: 0.994, spendUsd: 1 };

const base: BuyCardState = {
  chain,
  symbol: "NVDAc",
  amountUsd: 1,
  quote: ready,
  quoteError: null,
  quoteExpired: false,
  quoteDeadline: 180,
  account: BUYER,
  wallet,
  prepError: null,
  stale: false,
  plan,
  simulation: passed,
  phase: { kind: "idle" },
};

const signable = (s: BuyCardState) => {
  const v = buyCardView(s);
  return canSign({ sends: v.sends, receives: v.receives, check: v.check, sign: { simulation: v.simulation, busy: v.busy, onSign: () => {} } });
};

describe("buyCardView", () => {
  it("turns the button on only for a passed simulation of the plan on screen", () => {
    const v = buyCardView(base);
    expect(v.check).toMatchObject({ tone: "ok", title: "Passed simulation" });
    expect(v.check.items).toContain("approves 1 USDC only");
    expect(v.sends).toMatchObject({ amount: "−1", token: "USDC" });
    expect(v.receives).toMatchObject({ amount: "+0.00659474", token: "NVDAc" });
    expect(String(v.receives?.note)).toContain("min 0.00656177");
    expect(v.signLabel).toBe("Approve and buy · 2 signatures");
    expect(v.route.label).toBe("LI.FI · Nordstern Finance");
    expect(signable(base)).toBe(true);
  });

  it("keeps the button off for another plan's simulation, a failed one, a stale plan or an expired quote", () => {
    expect(signable({ ...base, simulation: { ...passed, planId: "0x01" as Hex } })).toBe(false);
    expect(signable({ ...base, simulation: { ok: false, planId: plan.id, block: BigInt(1), reason: "Step 2 of 2 (swap) would revert" } })).toBe(false);
    expect(buyCardView({ ...base, simulation: { ok: false, planId: plan.id, block: BigInt(1), reason: "nope" } }).check).toMatchObject({ tone: "stop", title: "Simulation failed" });
    expect(signable({ ...base, stale: true })).toBe(false);
    expect(signable({ ...base, quoteExpired: true })).toBe(false);
    expect(buyCardView({ ...base, quoteExpired: true }).check).toMatchObject({ tone: "partial", title: "This quote expired" });
  });

  it("stops on too little USDC or too little native coin for the simulated gas", () => {
    expect(buyCardView({ ...base, wallet: { ...wallet, usdcBalance: BigInt(999_999) } }).check).toMatchObject({ tone: "stop", title: "Not enough USDC" });
    // The plan cannot be built then either; the card names the balance, not the plan error.
    const short = buyCardView({ ...base, plan: null, simulation: null, prepError: "not enough USDC in this wallet for this amount", wallet: { ...wallet, usdcBalance: BigInt(3_782_249) }, quote: { ...ready, quote: { ...QUOTE, pay: { ...QUOTE.pay, amount: "100000000" } } } });
    expect(short.check).toMatchObject({ tone: "stop", title: "Not enough USDC", items: "· you have 3.782249, this buy needs 100" });
    expect(buyCardView({ ...base, wallet: { ...wallet, nativeBalance: BigInt(0) } }).check).toMatchObject({ tone: "stop", title: "Not enough ETH for gas" });
    expect(signable({ ...base, wallet: { ...wallet, nativeBalance: BigInt(0) } })).toBe(false);
    // The simulated gas costs 300000 x 0.01 gwei = 0.000003 ETH: holding just that is not enough, twice that is.
    const just = buyCardView({ ...base, wallet: { ...wallet, nativeBalance: BigInt(3_000_000_000_000) } }).check;
    expect(just).toMatchObject({ tone: "stop", title: "Not enough ETH for gas", items: "· you have 0.000003 ETH, keep about 0.000006 ETH for these transactions" });
    expect(signable({ ...base, wallet: { ...wallet, nativeBalance: BigInt(6_000_000_000_000) } })).toBe(true);
  });

  it("gives the cost total without its own ≈, which the card adds once", () => {
    const before = buyCardView({ ...base, plan: null, simulation: null, prepError: "not enough USDC in this wallet for this amount", wallet: { ...wallet, usdcBalance: BigInt(0) } });
    expect(before.cost.total).toMatch(/^\$\d/u);
    expect(buyCardView(base).cost.total).toMatch(/^[\d.]+ ETH gas$/u);
    for (const v of [before, buyCardView(base)]) expect(v.cost.total).not.toContain("≈");
  });

  it("asks for a wallet before quoting, and shows LI.FI's refusal", () => {
    expect(buyCardView({ ...base, account: null, quote: null, plan: null, simulation: null, wallet: null }).check).toMatchObject({ tone: "plain", title: "Connect a wallet to get a quote for it" });
    const refused = buyCardView({ ...base, quote: null, plan: null, simulation: null, quoteError: "LI.FI has no route for this amount right now." });
    expect(refused.check).toMatchObject({ tone: "stop", title: "No quote" });
    expect(refused.receives).toMatchObject({ amount: "—" });
    expect(refused.route.label).toBe("None");
  });

  it("lists every transaction the wallet will ask for, and says no new approval when none is needed", () => {
    const detail = buyCardView(base).check.detail!.map(([k, v]) => `${k}: ${v}`);
    expect(detail).toContain("Sign 1/2: USDC.approve: LI.FI Diamond 0x1231…4EaE may spend 1 USDC");
    expect(detail.find((d) => d.startsWith("Sign 2/2"))).toMatch(/1 USDC → at least 0\.00656177 NVDAc to your address 0x5520…0Ea0/);
    const approved = buildBuyPlan({ quote: QUOTE, wallet: { ...wallet, allowance: BigInt(1_000_000) }, quotedAtMs: 0 });
    const v = buyCardView({ ...base, plan: approved, simulation: { ...passed, planId: approved.id } });
    expect(v.check.items).toContain("no new approval");
    expect(v.signLabel).toBe("Buy NVDAc");
  });

  it("shows a sent transaction that was not confirmed as a stop, and keeps the button busy", () => {
    const v = buyCardView({ ...base, phase: { kind: "unconfirmed", step: 1, total: 2, hash: "0xabcdef0123456789" as Hex, nonce: 3 } });
    expect(v.check).toMatchObject({ tone: "stop", title: "Sent, not confirmed yet" });
    expect(v.busy).toBe(true);
  });

  it("holds the card until reload after a release, but not after an ordinary stop", () => {
    const released = buyCardView({ ...base, phase: { kind: "blocked", reason: "the nonce was used by another transaction" } });
    expect(released).toMatchObject({ held: true, busy: false, check: { tone: "stop", title: "Reload the page to sign again" } });
    expect(signable({ ...base, phase: { kind: "blocked", reason: "x" } })).toBe(false);
    const stopped = buyCardView({ ...base, phase: { kind: "blocked", reason: "declined in your wallet", at: 5 } });
    expect(stopped).toMatchObject({ held: false, check: { title: "Stopped before signing" } });
    expect(buyCardView(base).held).toBe(false);
  });
});
