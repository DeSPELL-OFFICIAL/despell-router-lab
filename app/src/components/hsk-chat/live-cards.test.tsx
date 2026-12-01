import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { encodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { WagmiProvider } from "wagmi";
import { LAB_CHAINS, makeWagmiConfig } from "@/components/wallet/config";
import { checkPaymentToSign, checkSettled, checkSettleTx, RECORD_ABI, SETTLE_ABI } from "@/lib/hsk-chat/checks";
import { NO_TXS, type PayPhase, type Prepared } from "@/lib/hsk-chat/payment-steps";
import type { Hex, OffersCard, PaymentCard, SettleCard, TxRequest, VerdictCard } from "@/lib/hsk-chat/types";
import { payButton, recordButton, settleNote, SettleView, signChainOf, type CardContext } from "./cards";

/*
  The cards with a live HSP payment: signing and settling on the payment's own
  network, what the settlement may carry, and the record that follows it.
*/

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const ESCROW = A(0xe5);
const TOKEN = A(0xc0);
const BUYER = privateKeyToAccount(generatePrivateKey()).address;
const SIG = `0x${"11".repeat(65)}` as Hex;
const MESSAGE = {
  orderId: H(1),
  buyer: BUYER,
  promiseHash: H(2),
  settlementChainId: "11155111",
  escrow: ESCROW,
  kind: 1,
  sellerShareBps: 9_000,
  tca: { chainId: "8453", blockNumber: "64225034", routeHash: H(3), bestRouteHash: H(4), routeOut: "999", bestOut: "1000", diffBps: -5 },
};
const verdict = {
  kind: "verdict",
  signer: BUYER,
  seller: { raw: "90000", formatted: "0.09", token: "USDC" },
  buyer: { raw: "10000", formatted: "0.01", token: "USDC" },
  typedData: { domain: {}, types: {}, primaryType: "Verdict", message: MESSAGE },
} as unknown as VerdictCard;
const payment = { kind: "hsp_payment", payTo: ESCROW, settlement: { chainId: 11155111, network: "sepolia", token: TOKEN, decimals: 6 }, mode: { hsp: "live" } } as unknown as PaymentCard;

type Message = typeof MESSAGE;
const asCall = (m: Message) => ({ ...m, settlementChainId: BigInt(m.settlementChainId), tca: { ...m.tca, chainId: BigInt(m.tca.chainId), blockNumber: BigInt(m.tca.blockNumber), routeOut: BigInt(m.tca.routeOut), bestOut: BigInt(m.tca.bestOut) } });
const settleTx = (m: Message = MESSAGE, to: Hex = ESCROW): TxRequest => ({ to, value: "0", data: encodeFunctionData({ abi: SETTLE_ABI, functionName: "settle", args: [asCall(m), SIG] }) });
const settleCard = (tx: TxRequest | null = settleTx(), over: Partial<SettleCard["settle"]> = {}): SettleCard => ({
  kind: "settle_and_record",
  commitmentId: "c_1",
  signer: { address: BUYER, verified: true },
  settle: { chain: { id: 11155111, name: "Ethereum Sepolia" }, escrow: ESCROW, status: "ready", tx, ...over },
  record: { chain: { id: 177, name: "HashKey Chain" }, escrow: A(0x177), status: "waiting_settlement", settlementNetwork: "HSP QA Ethereum Sepolia", settlementTx: null, tx: null, reason: null },
  mode: { hsp: "live", contracts: { settlement: "deployed", record177: "deployed" } },
  badges: [],
});
const check = (card: SettleCard, account: string | undefined = BUYER) => checkSettleTx(card, verdict, payment, account).check;

const ctx = (over: Partial<CardContext> = {}): CardContext => ({ reported: false, chatBusy: false, openWallet: () => {}, report: () => {}, account: BUYER, verdict, payment, ...over });
const draw = (card: SettleCard, over: Partial<CardContext> = {}) =>
  renderToStaticMarkup(
    <WagmiProvider config={makeWagmiConfig()}>
      <QueryClientProvider client={new QueryClient()}>
        <SettleView card={card} ctx={ctx(over)} />
      </QueryClientProvider>
    </WagmiProvider>,
  );

describe("the settlement", () => {
  it("passes only as exactly the signed verdict, to the paid escrow, on its network, without value, from its buyer", () => {
    expect(checkSettleTx(settleCard(), verdict, payment, BUYER)).toEqual({ check: { ok: true, problems: [] }, signature: SIG });
    expect(check(settleCard(settleTx(MESSAGE, A(9)))).ok).toBe(false);
    // Another contract named in every place of the answer is still not the one that was paid.
    expect(check(settleCard(settleTx(MESSAGE, A(9)), { escrow: A(9) })).ok).toBe(false);
    expect(check(settleCard(settleTx(), { escrow: null })).ok).toBe(false);
    expect(check(settleCard({ ...settleTx(), value: "1" })).ok).toBe(false);
    expect(check(settleCard(settleTx(), { chain: { id: 1, name: "Ethereum" } })).ok).toBe(false);
    expect(check(settleCard(), A(9)).ok).toBe(false);
    expect(checkSettleTx(settleCard(), verdict, payment, undefined).check.ok).toBe(false);
    expect(check(settleCard(null)).ok).toBe(false);
    expect(check(settleCard(settleTx(), { status: "unknown" })).ok).toBe(false);
    expect(checkSettleTx(settleCard(), verdict, undefined, BUYER).check.ok).toBe(false);
    expect(checkSettleTx(settleCard(), undefined, payment, BUYER).check.ok).toBe(false);
    expect(checkSettleTx(settleCard(), verdict, { ...payment, payTo: A(9) }, BUYER).check.ok).toBe(false);
    expect(checkSettleTx(settleCard(), verdict, { ...payment, settlement: { ...payment.settlement, chainId: 1 } }, BUYER).check.ok).toBe(false);
  });

  it("refuses a signed verdict that names another escrow or network than the payment", () => {
    for (const other of [{ escrow: A(9) }, { settlementChainId: "1" }]) {
      const m = { ...MESSAGE, ...other };
      const signed = { ...verdict, typedData: { ...verdict.typedData, message: m } } as VerdictCard;
      expect(checkSettleTx(settleCard(settleTx(m)), signed, payment, BUYER).check.problems).toHaveLength(1);
    }
  });

  it("refuses every changed field of the verdict, and any other call", () => {
    const changes: Array<Partial<Message>> = [{ orderId: H(9) }, { buyer: A(9) }, { promiseHash: H(9) }, { settlementChainId: "1" }, { escrow: A(9) }, { kind: 0 }, { sellerShareBps: 10_000 }];
    for (const c of changes) expect(check(settleCard(settleTx({ ...MESSAGE, ...c }))).ok, JSON.stringify(c)).toBe(false);
    for (const [k, v] of Object.entries({ chainId: "1", blockNumber: "1", routeHash: H(9), bestRouteHash: H(9), routeOut: "1", bestOut: "1", diffBps: 0 })) {
      expect(check(settleCard(settleTx({ ...MESSAGE, tca: { ...MESSAGE.tca, [k]: v } }))).ok, k).toBe(false);
    }
    const record: TxRequest = { to: ESCROW, value: "0", data: encodeFunctionData({ abi: RECORD_ABI, functionName: "record", args: [asCall(MESSAGE), SIG, "x", H(0)] }) };
    expect(check(settleCard(record)).problems).toContain("The settlement transaction cannot be read.");
    expect(check(settleCard({ ...settleTx(), data: "0xa9059cbb" })).ok).toBe(false);
  });

  it("has a button of its own, off until it is simulated, and none when it is not ready", () => {
    const html = draw(settleCard());
    expect(html.match(/<button[^>]*data-action="send-settle"[^>]*>/)?.[0]).toContain("disabled");
    expect(html).toContain("Pays 0.09 test USDC to the seller and 0.01 test USDC back to you");
    expect(html).toContain("Ethereum Sepolia gas");
    // Waiting for the settlement, the record has no button yet.
    expect(html).not.toContain("send-record");
    for (const status of ["simulated", "not_deployed", "unknown"] as const) expect(draw(settleCard(null, { status }))).not.toContain("send-settle");
    expect(draw(settleCard(settleTx(MESSAGE, A(9))))).toContain("does not go to the escrow that was paid");
    expect(draw(settleCard(null, { status: "unknown" }))).toContain("Could not be read just now");
    expect(settleNote(settleCard(), undefined)).not.toContain("undefined");
  });

  it("has no button for a signature that was not verified, and says so when this page has not the network", () => {
    expect(draw({ ...settleCard(), signer: { address: BUYER, verified: false } })).not.toContain("send-settle");
    const far = { ...verdict, typedData: { ...verdict.typedData, message: { ...MESSAGE, settlementChainId: "133" } } } as VerdictCard;
    const html = draw(settleCard(settleTx({ ...MESSAGE, settlementChainId: "133" }), { chain: { id: 133, name: "HashKey Chain Testnet" } }), { verdict: far, payment: { ...payment, settlement: { ...payment.settlement, chainId: 133 } } });
    expect(html).toContain("This page cannot switch your wallet to chain 133.");
    expect(html.match(/<button[^>]*data-action="send-settle"[^>]*>/)?.[0]).toContain("disabled");
  });

  it("offers to read it again only where it could not be read, and a signature was reported", () => {
    const unread = settleCard(null, { status: "unknown" });
    expect(draw(unread, { verdictSig: SIG })).toContain('data-action="ask-settlement"');
    expect(draw(unread)).not.toContain("ask-settlement");
    for (const c of [settleCard(), settleCard(null, { status: "not_deployed" }), settleCard(null, { status: "simulated" })]) expect(draw(c, { verdictSig: SIG })).not.toContain("ask-settlement");
    expect(draw(settleCard(null, { status: "simulated" }))).not.toMatch(/allowed/);
  });

  it("switches to the settlement's network, and is never offered again once sent", () => {
    const s = { hasAccount: true, checkOk: true, sim: "passed" as const, onChain: false, sending: false, done: false, chainName: "Sepolia", sendLabel: "Send settlement" };
    expect(recordButton(s)).toEqual({ kind: "switch", label: "Switch to Sepolia", disabled: false });
    expect(recordButton({ ...s, onChain: true })).toEqual({ kind: "send", label: "Send settlement", disabled: false });
    expect(recordButton({ ...s, onChain: true, unconfirmed: true }).kind).toBe("receipt");
    expect(recordButton({ ...s, onChain: true, done: true }).disabled).toBe(true);
  });

  it("takes a record only for the settlement that was sent, of the same sale", () => {
    const ready = (tx: Hex | null): SettleCard => ({ ...settleCard(), record: { ...settleCard().record, status: "ready", settlementTx: tx } });
    expect(checkSettled(settleCard(), ready(H(5)), H(5))).toEqual({ ok: true, problems: [] });
    expect(checkSettled(settleCard(), ready(H(6)), H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), ready(H(0)), H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), ready(null), H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), { ...ready(H(5)), commitmentId: "c_2" }, H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), { ...ready(H(5)), signer: { address: A(9), verified: true } }, H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), { ...ready(H(5)), settle: { ...settleCard().settle, tx: settleTx(MESSAGE, A(9)) } }, H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), { ...ready(H(5)), settle: { ...settleCard().settle, tx: settleTx({ ...MESSAGE, sellerShareBps: 1 }) } }, H(5)).ok).toBe(false);
    expect(checkSettled(settleCard(), undefined, H(5)).ok).toBe(false);
    // Not taken yet: the reason is shown, nothing to check.
    expect(checkSettled(settleCard(), settleCard(), H(5)).ok).toBe(true);
  });
});

describe("the payment's button", () => {
  const prep: Prepared = {
    payTo: ESCROW,
    payer: BUYER,
    amount: { raw: "100000", formatted: "0.1", token: "USDC" },
    typedData: {
      domain: { name: "USDC", version: "2", chainId: 11155111, verifyingContract: TOKEN },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }] },
      primaryType: "TransferWithAuthorization",
      message: { from: BUYER, to: ESCROW, value: "100000" },
    },
    balanceSufficient: true,
  };
  const offers = { fee: { raw: "100000" } } as unknown as OffersCard;
  const s = { hasAccount: true, checkOk: true, chatBusy: false, simulated: false, signOk: true, switchTo: null as string | null };

  it("knows Ethereum Sepolia and asks for a switch to the request's own network before signing", () => {
    expect(LAB_CHAINS.map((c) => c.id)).toContain(11155111);
    expect(payButton({ kind: "prepared", prep }, { ...s, switchTo: "Sepolia" })).toEqual({ label: "Switch to Sepolia", do: "switch", disabled: false });
    expect(payButton({ kind: "prepared", prep }, s)).toEqual({ label: "Sign payment", do: "sign", disabled: false });
    // A request that does not pass its check is not signed, and no network is switched for it.
    expect(payButton({ kind: "prepared", prep }, { ...s, signOk: false, switchTo: "Sepolia" })).toEqual({ label: "Check again", do: "prepare", disabled: false });
    expect(checkPaymentToSign(prep, payment, offers, BUYER)).toEqual({ ok: true, problems: [] });
    const elsewhere = { ...prep, typedData: { ...prep.typedData, domain: { ...prep.typedData.domain, chainId: 8453 } } };
    expect(checkPaymentToSign(elsewhere, payment, offers, BUYER).ok).toBe(false);
  });

  it("names a network to switch to only for a live request that passed its check", () => {
    expect(signChainOf({ kind: "prepared", prep }, true, false)).toBe(11155111);
    expect(signChainOf({ kind: "prepared", prep }, false, false)).toBeNull();
    expect(signChainOf({ kind: "prepared", prep }, true, true)).toBeNull();
    expect(signChainOf({ kind: "idle" }, true, false)).toBeNull();
  });

  it("says why a request cannot be signed", () => {
    expect(checkPaymentToSign({ ...prep, balanceSufficient: false }, payment, offers, BUYER).problems.join(" ")).toMatch(/holds less than the route fee.*or its balance could not be read/);
    expect(checkPaymentToSign({ ...prep, balanceSufficient: null }, payment, offers, BUYER).ok).toBe(false);
    expect(checkPaymentToSign(prep, payment, offers, A(9)).problems.join(" ")).toContain(`${BUYER.slice(0, 6)}…${BUYER.slice(-4)}: switch to it`);
  });

  it("never prepares, signs or submits a payment that may be on its way", () => {
    const never: PayPhase[] = [
      { kind: "working", label: "Submitting to HSP…" },
      { kind: "waiting", label: "Waiting for HSP to confirm…", txs: NO_TXS },
      { kind: "stopped", message: "", txs: NO_TXS },
      { kind: "paid", txs: NO_TXS, amountRaw: null },
      { kind: "failed", message: "", txs: NO_TXS },
    ];
    for (const hasAccount of [true, false]) {
      for (const phase of never) {
        const b = payButton(phase, { ...s, hasAccount });
        expect(b === null || b.do === "none" || b.do === "check", phase.kind).toBe(true);
      }
    }
    expect(payButton({ kind: "stopped", message: "", txs: NO_TXS }, s)).toEqual({ label: "Check again", do: "check", disabled: false });
    expect(payButton({ kind: "signed", message: "" }, s)?.do).toBe("finalize");
    expect(payButton({ kind: "confirm", prep, confirmed: { payTo: ESCROW, payer: BUYER, amountRaw: "100000" } }, s)?.do).toBe("submit");
    expect(payButton({ kind: "error", message: "" }, s)?.do).toBe("prepare");
  });
});
