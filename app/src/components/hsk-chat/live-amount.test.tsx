import { createRelayHspClient, feeInRange as toolsFeeInRange, FEE_SLACK_BPS as TOOLS_SLACK } from "@despell-lab/hsk";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress, hashTypedData, keccak256, stringToBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import { makeWagmiConfig } from "@/components/wallet/config";
import { checkPaymentToSign, checkVerdict, FEE_SLACK_BPS, feeInRange } from "@/lib/hsk-chat/checks";
import { hskMetadataSchema } from "@/lib/hsk-chat/messages";
import { finalizePayment, nextOf, submitPayment, type Held, type PayIo, type PayPhase, type Prepared } from "@/lib/hsk-chat/payment-steps";
import { runStubTool } from "@/lib/hsk-chat/stub-tools";
import { toViemTypedData } from "@/lib/hsk-chat/typed-data";
import type { ComparisonCard, Hex, OffersCard, PaymentCard, TypedData, VerdictCard } from "@/lib/hsk-chat/types";
import { networkName, PaymentAmount, VerdictView } from "./cards";

/*
  A live HSP payment whose amount is not exactly the route fee: HSP is given
  the price in USD and answers with its own token amount. The first real answer
  was 100021 for 0.10 USD, over a window of an hour. An amount within 1% of the
  fee is taken, shown exactly, and held to: what is signed, confirmed, paid and
  split is that one amount.
*/

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const ESCROW = A(0xe5);
const TOKEN = A(0xc0);
const BUYER = privateKeyToAccount(generatePrivateKey()).address;
const SIG = `0x${"11".repeat(65)}` as Hex;
const FLOW = "8ecb5c2c-91cf-4bde-91a1-e4abfce191ab";
const card = {
  kind: "hsp_payment",
  flowId: FLOW,
  price: { usd: "0.10" },
  payTo: ESCROW,
  settlement: { chainId: 11155111, name: "Ethereum Sepolia", network: "sepolia", token: TOKEN, decimals: 6 },
  mode: { hsp: "live" },
} as unknown as PaymentCard;
const offers = { fee: { raw: "100000", formatted: "0.1", token: "USDC", paidVia: "HSP" } } as unknown as OffersCard;

/** The relay's prepare answer in the form HSP gave it: the chain id in hex text, the window an hour. */
const relayPrepared = (value: string, nowSec: number, chainId: unknown = "0xaa36a7") => ({
  pay_to: ESCROW,
  payer: BUYER,
  token_total_raw: value,
  quote_expires_at: new Date((nowSec + 300) * 1000).toISOString(),
  balance_sufficient: true,
  eip712: {
    domain: { name: "USDC", version: "2", chainId, verifyingContract: TOKEN },
    types: {
      EIP712Domain: ["name:string", "version:string", "chainId:uint256", "verifyingContract:address"].map((f) => ({ name: f.split(":")[0], type: f.split(":")[1] })),
      TransferWithAuthorization: ["from:address", "to:address", "value:uint256", "validAfter:uint256", "validBefore:uint256", "nonce:bytes32"].map((f) => ({ name: f.split(":")[0], type: f.split(":")[1] })),
    },
    primaryType: "TransferWithAuthorization",
    message: { from: BUYER, to: ESCROW, value, validAfter: "0", validBefore: String(nowSec + 3600), nonce: H(0xabc) },
  },
});
async function prepareThrough(value: string, chainId?: unknown) {
  const nowSec = 1_796_107_431;
  const client = createRelayHspClient({
    url: "https://relay.invalid",
    secret: "s".repeat(40),
    escrow: ESCROW,
    chainId: 11155111,
    token: TOKEN,
    decimals: 6,
    nowSec: () => nowSec,
    fetch: (async () => new Response(JSON.stringify(relayPrepared(value, nowSec, chainId)))) as typeof fetch,
  });
  const known = { flowId: FLOW, orderId: keccak256(stringToBytes(`despell-hsp-flow:${FLOW}`)), promiseHash: H(2), priceUsd: "0.10", priceRaw: "100000", decimals: 6, payTo: ESCROW, chainId: 11155111, network: "sepolia", token: TOKEN, routerAddress: A(7), promiseSignature: null, payer: null, amountRaw: null, simStage: null };
  return client.prepare(known, BUYER);
}

const prepOf = (value: string, over: { message?: Record<string, unknown> } = {}): Prepared => ({
  payTo: ESCROW,
  payer: BUYER,
  amount: { raw: value, formatted: "0.1", token: "USDC" },
  typedData: { ...(relayPrepared(value, 1) as { eip712: unknown }).eip712 as TypedData, domain: { name: "USDC", version: "2", chainId: 11155111, verifyingContract: TOKEN }, message: { ...relayPrepared(value, 1).eip712.message, ...over.message } },
  balanceSufficient: true,
});

describe("the amount HSP asks to be signed", () => {
  it("goes from HSP's own form through the server to the card's check", async () => {
    const r = await prepareThrough("100021");
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    const p = r.value.prepared;
    const prep: Prepared = { payTo: p.payTo, payer: p.payer, amount: { raw: p.amountRaw, formatted: "0.100021", token: "USDC" }, typedData: p.typedData as TypedData, balanceSufficient: p.balanceSufficient };
    expect(prep.typedData.domain.chainId).toBe(11155111);
    expect(checkPaymentToSign(prep, card, offers, BUYER)).toEqual({ ok: true, problems: [] });
    // The wallet hashes what the card checked as the relay hashes what HSP sent.
    const raw = relayPrepared("100021", 1_796_107_431).eip712 as unknown as TypedData;
    expect(hashTypedData(toViemTypedData(prep.typedData))).toBe(hashTypedData(toViemTypedData({ ...raw, domain: { ...raw.domain, chainId: 11155111 } })));
  });

  it("reaches the card with its chain id as a number, whichever way HSP writes it, or not at all", async () => {
    for (const chainId of ["0xaa36a7", "0xAA36A7", "11155111", 11155111]) {
      const r = await prepareThrough("100021", chainId);
      expect(r.ok && (r.value.prepared.typedData as TypedData).domain.chainId, String(chainId)).toBe(11155111);
    }
    for (const chainId of ["0x1", 1, "sepolia", "", null, 11155111.5]) expect((await prepareThrough("100021", chainId)).ok, String(chainId)).toBe(false);
  });

  it("is taken within 1% of the fee, both ends included, and not beyond", () => {
    for (const v of ["99000", "99999", "100000", "100021", "101000"]) expect(checkPaymentToSign(prepOf(v), card, offers, BUYER), v).toEqual({ ok: true, problems: [] });
    for (const v of ["0", "98999", "101001", "1000000", "100000000000"]) expect(checkPaymentToSign(prepOf(v), card, offers, BUYER).problems.join(" "), v).toContain("more than 1% away from the route fee");
    for (const v of ["", "-100000", "0x186b5", "1e5", "100000.0", " 100000"]) {
      expect(feeInRange(v, "100000"), v).toBe(false);
      expect(checkPaymentToSign({ ...prepOf("100000"), amount: { raw: v } }, card, offers, BUYER).ok, v).toBe(false);
    }
  });

  it("has the tools' own range", () => {
    expect(FEE_SLACK_BPS).toBe(TOOLS_SLACK);
    for (const v of [0n, 98_999n, 99_000n, 99_001n, 100_000n, 100_021n, 100_999n, 101_000n, 101_001n, 10n ** 12n]) expect(feeInRange(v.toString(), "100000"), String(v)).toBe(toolsFeeInRange(v, 6));
  });

  it("is refused when the document asks for another one, also inside the 1%", () => {
    for (const value of ["100000", "100020", "100022", "99000", "0x186b5"]) expect(checkPaymentToSign(prepOf("100021", { message: { value } }), card, offers, BUYER).ok, value).toBe(false);
  });

  it("is exactly the fee where HSP is simulated", () => {
    const sim = { ...card, mode: { hsp: "simulated" } } as PaymentCard;
    const doc = { domain: { name: "DeSpell HSP simulation", version: "1" }, types: { P: [{ name: "flowId", type: "string" }] }, primaryType: "P", message: { flowId: "x" } };
    expect(checkPaymentToSign({ ...prepOf("100000"), typedData: doc }, sim, offers, BUYER).ok).toBe(true);
    expect(checkPaymentToSign({ ...prepOf("100021"), typedData: doc }, sim, offers, BUYER).ok).toBe(false);
  });
});

describe("one amount from the signature to the payment", () => {
  const setup = (answers: Record<string, Record<string, unknown>>) => {
    const phases: PayPhase[] = [];
    const told: Array<string | null> = [];
    const held: Held = { prep: prepOf("100021"), signature: SIG, confirmed: null };
    const io: PayIo = { step: async (a) => answers[a], set: (p) => void phases.push(p), paid: (raw) => void told.push(raw), now: () => 0, sleep: async () => {}, until: 0, alive: () => true };
    return { io, held, told, last: () => phases.at(-1)! };
  };
  const confirm = (amountRaw: string) => ({ confirm: { payTo: ESCROW, payer: BUYER, amountRaw } });
  const status = (raw?: string) => ({ stage: "submitted", payment: { status: "payment-safe", attributionVerified: true, txHash: H(7) }, register: { state: "confirmed", txHash: H(8) }, ready: true, ...(raw ? { amount: { raw } } : {}) });

  it("confirms only the signed amount, not the fee", async () => {
    const t = setup({ hsp_finalize: confirm("100021") });
    await finalizePayment(t.io, t.held);
    expect(t.last()).toMatchObject({ kind: "confirm", confirmed: { amountRaw: "100021" } });
    for (const other of ["100000", "100020", "100022"]) {
      const bad = setup({ hsp_finalize: confirm(other) });
      await finalizePayment(bad.io, bad.held);
      expect(bad.last().kind, other).toBe("failed");
      expect(bad.held.confirmed).toBeNull();
    }
  });

  it("sends the server the signed amount, also after a lost answer, and never the fee", async () => {
    const run = async (lost: boolean) => {
      const sent: Array<{ action: string; args: Record<string, unknown> }> = [];
      const held: Held = { prep: prepOf("100021"), signature: SIG, confirmed: null };
      const io: PayIo = {
        step: async (action, args) => {
          sent.push({ action, args });
          if (action === "hsp_finalize") {
            if (lost) throw new Error("lost");
            return confirm("100021");
          }
          return action === "hsp_status" && sent.every((c) => c.action !== "hsp_submit") ? { stage: "finalized", payment: null } : status("100021");
        },
        set: () => {}, paid: () => {}, now: () => 0, sleep: async () => {}, until: 0, alive: () => true,
      };
      await finalizePayment(io, held);
      await submitPayment(io, held);
      return sent.filter((c) => c.action === "hsp_finalize" || c.action === "hsp_submit").map((c) => [c.action, (c.args.confirmed as { amountRaw: string }).amountRaw]);
    };
    for (const lost of [false, true]) expect(await run(lost), String(lost)).toEqual([["hsp_finalize", "100021"], ["hsp_submit", "100021"]]);
  });

  it("tells the paid amount, and stops where another one was registered", async () => {
    const t = setup({ hsp_finalize: confirm("100021"), hsp_submit: status(), hsp_status: status("100021") });
    await finalizePayment(t.io, t.held);
    await submitPayment(t.io, t.held);
    expect(t.last()).toMatchObject({ kind: "paid", amountRaw: "100021" });
    expect(t.told).toEqual(["100021"]);
    const other = setup({ hsp_finalize: confirm("100021"), hsp_submit: status(), hsp_status: status("100000") });
    await finalizePayment(other.io, other.held);
    await submitPayment(other.io, other.held);
    expect(other.last()).toMatchObject({ kind: "failed", message: expect.stringContaining("another amount") });
    expect(other.told).toEqual([]);
    expect(nextOf(status("100021"))).toMatchObject({ kind: "paid", amountRaw: "100021" });
    for (const bad of [status(), status("x"), status("-1")]) expect(nextOf(bad)).toMatchObject({ kind: "paid", amountRaw: null });
  });

  it("carries the paid amount with the payment's report, as digits only", () => {
    const report = (amountRaw?: unknown) => ({ hsk: { step: "payment", commitmentId: "c", flowId: "f", state: { p: "t" }, ...(amountRaw === undefined ? {} : { amountRaw }) } });
    expect(hskMetadataSchema.parse(report("100021"))).toMatchObject({ hsk: { amountRaw: "100021" } });
    expect(hskMetadataSchema.safeParse(report()).success).toBe(true);
    for (const bad of ["1e5", "-1", "", 100021, "9".repeat(79)]) expect(hskMetadataSchema.safeParse(report(bad)).success, String(bad)).toBe(false);
  });
});

/** A whole stand-in sale, its payment then said to be a live one of `paid`. */
async function sale(paid: bigint, outcome: "good" | "partial" | "bad") {
  const payer = privateKeyToAccount(generatePrivateKey());
  const c = await runStubTool("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }, undefined, { outcome });
  if (!c.ok) throw new Error(c.message);
  const commitmentId = c.commitmentId as string;
  let state = { ...(c as { state: Record<string, string> }).state };
  const run = async (name: string, args: Record<string, unknown>) => {
    const a = (await runStubTool(name, { commitmentId, ...args, state })) as unknown as Record<string, unknown> & { state?: Record<string, string> };
    state = { ...state, ...(a.state ?? {}) };
    return a;
  };
  const simulated = (await run("hsp_pay", {})).card as PaymentCard;
  const prep = (await run("hsp_prepare", { flowId: simulated.flowId, payer: payer.address })) as unknown as { typedData: TypedData };
  const fin = (await run("hsp_finalize", { flowId: simulated.flowId, signature: await payer.signTypedData(toViemTypedData(prep.typedData)) })) as unknown as { confirm: unknown };
  await run("hsp_submit", { flowId: simulated.flowId, confirmed: fin.confirm });
  await run("hsp_status", { flowId: simulated.flowId });
  const comparison = (await run("verify_best_execution", {})).card as ComparisonCard;
  const made = (await run("verdict", {})).card as VerdictCard;
  const seller = (paid * BigInt(made.sellerShareBps)) / 10_000n;
  const amount = (raw: bigint) => ({ raw: raw.toString(), formatted: (Number(raw) / 1e6).toString(), token: "USDC" });
  const verdict: VerdictCard = { ...made, seller: amount(seller), buyer: amount(paid - seller) };
  const payment: PaymentCard = { ...simulated, mode: { ...simulated.mode, hsp: "live" } };
  return { commitment: { ...(c.card as OffersCard), commitmentId }, payment, simulated, comparison, verdict, amount };
}

describe("the split of what was paid", { timeout: 30_000 }, () => {
  it("adds up to the paid amount, rounded as the contract does, for each verdict", async () => {
    for (const outcome of ["good", "partial", "bad"] as const) {
      const w = await sale(100_021n, outcome);
      const check = (v: VerdictCard, paid?: string) => checkVerdict(v, w.commitment, w.comparison, w.payment, paid);
      expect(check(w.verdict, "100021"), outcome).toEqual({ ok: true, problems: [] });
      // Not the fee, not another amount, and not a paid amount nobody knows.
      for (const paid of ["100000", "100020", "100022", "x", undefined]) expect(check(w.verdict, paid).ok, `${outcome} ${paid}`).toBe(false);
      // The same sum split otherwise.
      const s = BigInt(w.verdict.seller.raw), b = BigInt(w.verdict.buyer.raw);
      const moved = s > 0n ? { seller: w.amount(s - 1n), buyer: w.amount(b + 1n) } : { seller: w.amount(s + 1n), buyer: w.amount(b - 1n) };
      expect(check({ ...w.verdict, ...moved }, "100021").ok, outcome).toBe(false);
    }
  });

  it("keeps Sign verdict off unless the card is given the amount that was paid", async () => {
    const w = await sale(100_021n, "partial");
    const button = (paidRaw?: string) =>
      renderToStaticMarkup(
        <WagmiProvider config={makeWagmiConfig()}>
          <QueryClientProvider client={new QueryClient()}>
            <VerdictView card={w.verdict} ctx={{ reported: false, chatBusy: false, openWallet: () => {}, report: () => {}, account: w.verdict.signer, commitment: w.commitment, comparison: w.comparison, payment: w.payment, paidRaw }} />
          </QueryClientProvider>
        </WagmiProvider>,
      ).match(/<button[^>]*data-action="sign"[^>]*>/u)![0];
    expect(button("100021")).not.toContain("disabled");
    for (const paid of [undefined, "100000", "100022"]) expect(button(paid), String(paid)).toContain("disabled");
  });

  it("does not take a paid amount outside the 1%, whatever it adds up to", async () => {
    for (const paid of [98_999n, 101_001n]) {
      const w = await sale(paid, "good");
      expect(checkVerdict(w.verdict, w.commitment, w.comparison, w.payment, paid.toString()).ok, String(paid)).toBe(false);
    }
  });

  it("is of the fee where HSP is simulated", async () => {
    const w = await sale(100_000n, "partial");
    expect(checkVerdict(w.verdict, w.commitment, w.comparison, w.simulated)).toEqual({ ok: true, problems: [] });
    const odd = await sale(100_021n, "partial");
    expect(checkVerdict(odd.verdict, odd.commitment, odd.comparison, odd.simulated, "100021").ok).toBe(false);
  });
});

describe("what the payment card says of the amount", () => {
  const draw = (raw: string, c: PaymentCard = card) => renderToStaticMarkup(<PaymentAmount card={c} raw={raw} token="USDC" />);

  it("shows it exactly, and says whose it is only where it is not the price", () => {
    expect(draw("100021")).toContain("0.100021 test USDC");
    expect(draw("100021")).toContain("HSP’s amount for 0.10 USD");
    expect(draw("99979")).toContain("0.099979 test USDC");
    expect(draw("99979")).toContain("HSP’s amount");
    expect(draw("100000")).toContain("0.1 test USDC");
    expect(draw("100000")).not.toContain("HSP’s amount");
    // No reason is given for the difference: none is known.
    expect(draw("100021")).not.toMatch(/fee|rate|conver|because/i);
  });

  it("names the network as the settlement card does", () => {
    expect(networkName(card)).toBe("Ethereum Sepolia");
    expect(networkName({ ...card, settlement: { ...card.settlement, name: undefined } } as PaymentCard)).toBe("sepolia");
  });
});
