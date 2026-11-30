import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { WagmiProvider } from "wagmi";
import { makeWagmiConfig } from "@/components/wallet/config";
import { checkComparison, checkPaymentToSign, checkRecord, checkSwap, checkVerdict, KNOWN_ROUTERS, RECORD_ABI } from "@/lib/hsk-chat/checks";
import { encodeFunctionData, erc20Abi, hashTypedData } from "viem";
import type { SettleCard } from "@/lib/hsk-chat/types";
import { runStubTool, type Outcome } from "@/lib/hsk-chat/stub-tools";
import { toViemTypedData } from "@/lib/hsk-chat/typed-data";
import type { ComparisonCard, Hex, OffersCard, PaymentCard, SwapCardValues, TypedData, VerdictCard } from "@/lib/hsk-chat/types";
import { ComparisonView, OffersView, recordButton, recordNote, SettleView, swapPrerequisite, SwapView, VerdictView, type CardContext } from "./cards";

/*
  Card rendering and the sign gate: a card drawn from consistent tool answers
  turns its button on; the same card with one changed value, the wrong wallet
  or a stand-in tool keeps it off.
*/

function wrap(node: ReactNode) {
  return renderToStaticMarkup(
    <WagmiProvider config={makeWagmiConfig()}>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </WagmiProvider>,
  );
}

const button = (html: string, action: string) => html.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`))?.[0] ?? "";
const checkState = (html: string) => html.match(/data-check="([a-z]+)"/)?.[1];

async function walk(outcome: Outcome) {
  const key = generatePrivateKey();
  const payer = privateKeyToAccount(key);
  const c = await runStubTool("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }, undefined, { outcome });
  if (!c.ok) throw new Error(c.message);
  const commitmentId = c.commitmentId as string;
  const commitment = { ...(c.card as OffersCard), commitmentId };
  let state: Record<string, string> = { ...(c as { state: Record<string, string> }).state };
  const run = async (name: string, args: Record<string, unknown>) => {
    const a = (await runStubTool(name, { commitmentId, ...args, state })) as unknown as Record<string, unknown> & { state?: Record<string, string> };
    state = { ...state, ...(a.state ?? {}) };
    return a;
  };
  const pay = await run("hsp_pay", {});
  const payment = (pay as unknown as { card: PaymentCard }).card;
  const prep = (await run("hsp_prepare", { flowId: payment.flowId, payer: payer.address })) as unknown as {
    payTo: Hex;
    payer: Hex;
    amount: { raw: string; formatted: string; token: string };
    typedData: TypedData;
    balanceSufficient: boolean;
  };
  const signature = await payer.signTypedData(toViemTypedData(prep.typedData));
  const fin = (await run("hsp_finalize", { flowId: payment.flowId, signature })) as unknown as { confirm: unknown };
  await run("hsp_submit", { flowId: payment.flowId, confirmed: fin.confirm });
  await run("hsp_status", { flowId: payment.flowId });
  const comparison = ((await run("verify_best_execution", {})) as unknown as { card: ComparisonCard }).card;
  const verdict = ((await run("verdict", {})) as unknown as { card: VerdictCard }).card;
  const swap = ((await run("swap_card", { account: payer.address })) as unknown as { card: SwapCardValues }).card;
  return { payer, commitment, payment, prep, comparison, verdict, swap };
}

const noop = () => {};
const ctx = (over: Partial<CardContext>): CardContext => ({ reported: false, chatBusy: false, openWallet: noop, report: noop, ...over });

describe("/hsk cards", { timeout: 30_000 }, () => {
  it("draws the offers and the comparison from the tool answers, with their checks passing", async () => {
    const w = await walk("partial");
    const promise = renderToStaticMarkup(<OffersView card={w.commitment} />);
    expect(promise).toContain("Sellers&#x27; offers");
    expect(promise).toContain(`block ${w.commitment.blockNumber}`);
    expect(checkState(promise)).toBe("ok");
    const table = renderToStaticMarkup(<ComparisonView card={w.comparison} ctx={ctx({ commitment: w.commitment })} />);
    expect(table).toContain("Within tolerance");
    expect(checkState(table)).toBe("ok");
  });

  for (const scene of ["good", "partial", "bad"] as const) {
    it(`turns Sign verdict on only for the payer and a consistent verdict (${scene})`, async () => {
      const w = await walk(scene);
      const base = { commitment: w.commitment, comparison: w.comparison, payment: w.payment };
      const ok = wrap(<VerdictView card={w.verdict} ctx={ctx({ ...base, account: w.payer.address })} />);
      expect(checkState(ok)).toBe("ok");
      expect(button(ok, "sign")).not.toContain("disabled");

      const stranger = privateKeyToAccount(generatePrivateKey()).address;
      expect(button(wrap(<VerdictView card={w.verdict} ctx={ctx({ ...base, account: stranger })} />), "sign")).toContain("disabled");

      // One value the model or a tool could get wrong: the verdict kind, the promise it names, the seller's share.
      const flipped: VerdictCard = { ...w.verdict, verdict: w.verdict.verdict === "buy" ? "refund" : "buy" };
      const otherPromise: VerdictCard = { ...w.verdict, typedData: { ...w.verdict.typedData, message: { ...w.verdict.typedData.message, promiseHash: `0x${"ab".repeat(32)}` } } };
      const bigShare: VerdictCard = { ...w.verdict, sellerShareBps: 10_000, typedData: { ...w.verdict.typedData, message: { ...w.verdict.typedData.message, sellerShareBps: 10_000 } } };
      for (const bad of scene === "good" ? [flipped, otherPromise] : [flipped, otherPromise, bigShare]) {
        const html = wrap(<VerdictView card={bad} ctx={ctx({ ...base, account: w.payer.address })} />);
        expect(checkState(html)).toBe("stop");
        expect(button(html, "sign")).toContain("disabled");
      }
    });
  }

  it("keeps the swap card's button off for a stand-in tool", async () => {
    const w = await walk("good");
    const html = wrap(<SwapView card={w.swap} ctx={ctx({ commitment: w.commitment, account: w.payer.address })} />);
    expect(html).toContain("Card check failed");
    expect(button(html, "sign")).toContain("disabled");
    // The approval itself reads back as exactly this swap's amount; only the missing simulation stops it.
    expect(html).not.toContain("approval is not exactly");
  });

  it("refuses a comparison at another block and a simulated payment that asks for a real signature", async () => {
    const w = await walk("good");
    expect(checkComparison({ ...w.comparison, blockNumber: "1" }, w.commitment).ok).toBe(false);
    expect(checkPaymentToSign(w.prep, w.payment, w.commitment, w.payer.address).ok).toBe(true);
    const real = { ...w.prep, typedData: { ...w.prep.typedData, domain: { ...w.prep.typedData.domain, chainId: 8453, verifyingContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" } } };
    expect(checkPaymentToSign(real, w.payment, w.commitment, w.payer.address).ok).toBe(false);
  });

  it("passes a live-shaped swap only as approve then swap to the approved spender", async () => {
    const w = await walk("good");
    const live: SwapCardValues = { ...w.swap, stub: false, simulation: { status: "passed", block: "latest", reason: null } };
    expect(checkSwap(live, w.commitment, w.payer.address, w.comparison)).toEqual({ ok: true, problems: [] });
    const [approve, swap] = live.steps;
    const usdc = approve.tx.to;
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [w.payer.address, 1n] });
    const bad: SwapCardValues[] = [
      { ...live, steps: [swap, approve] },
      { ...live, steps: [approve, swap, swap] },
      { ...live, steps: [approve, { ...swap, tx: { ...swap.tx, to: w.payer.address } }] },
      { ...live, steps: [approve, { ...swap, tx: { ...swap.tx, to: usdc, data: transfer } }] },
      { ...live, steps: [approve, { ...swap, tx: { ...swap.tx, data: transfer } }] },
      { ...live, steps: [approve, { ...swap, tx: { ...swap.tx, value: "1" } }] },
      { ...live, receives: null },
    ];
    // A bought route's swap goes where the opened promise's route goes; without that it is not signed.
    expect(checkSwap(live, w.commitment, w.payer.address).ok).toBe(false);
    // Its router is one known for the route's own vendor, in the swap card and in the comparison, not the answer's word.
    const unknown = "0x00000000000000000000000000000000deadbeef" as const;
    const to = (t: Hex): SwapCardValues => ({ ...live, steps: [{ ...approve, spender: t, tx: { ...approve.tx, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [t, BigInt(live.sends.raw)] }) } } as (typeof live.steps)[number], { ...swap, tx: { ...swap.tx, to: t } }] });
    expect(checkSwap(to(swap.tx.to), w.commitment, w.payer.address, w.comparison)).toEqual({ ok: true, problems: [] });
    const lied: ComparisonCard = { ...w.comparison, route: { ...w.comparison.route!, to: unknown } };
    expect(checkSwap(to(unknown), w.commitment, w.payer.address, lied).problems).toContain("The swap goes to a contract not known for its route.");
    expect(checkSwap({ ...to(unknown), which: "best_found" }, w.commitment, w.payer.address, w.comparison).ok).toBe(false);
    // Another vendor's router is not this route's.
    expect(checkSwap({ ...live, route: { ...live.route, vendor: "OpenOcean" } }, w.commitment, w.payer.address, w.comparison).ok).toBe(false);
    expect(checkSwap({ ...live, route: { ...live.route, vendor: "Nobody" } }, w.commitment, w.payer.address, w.comparison).ok).toBe(false);
    for (const t of [unknown, KNOWN_ROUTERS.OpenOcean[0]]) expect(checkComparison({ ...w.comparison, route: { ...w.comparison.route!, to: t } }, w.commitment).problems).toContain("The sold route goes to a contract not known for it.");
    expect(checkComparison({ ...w.comparison, route: undefined }, w.commitment).ok).toBe(false);
    expect(checkComparison({ ...w.comparison, seller: { ...w.comparison.seller, source: "OpenOcean" } }, w.commitment).problems).toContain("The route is not from the seller's source.");
    for (const card of bad) expect(checkSwap(card, w.commitment, w.payer.address, w.comparison).ok).toBe(false);
  });

  it("turns Sign verdict off when the verdict names another escrow order or escrow than the payment", async () => {
    const w = await walk("good");
    const base = { commitment: w.commitment, comparison: w.comparison, account: w.payer.address };
    const other = (m: Record<string, unknown>): VerdictCard => ({ ...w.verdict, typedData: { ...w.verdict.typedData, message: { ...w.verdict.typedData.message, ...m } } });
    for (const v of [other({ orderId: `0x${"cd".repeat(32)}` }), other({ escrow: w.payer.address })]) {
      const html = wrap(<VerdictView card={{ ...v, digest: hashTypedData(toViemTypedData(v.typedData)) }} ctx={ctx({ ...base, payment: w.payment })} />);
      expect(button(html, "sign")).toContain("disabled");
    }
    // Without the payment card the verdict cannot be tied to an order at all.
    expect(button(wrap(<VerdictView card={w.verdict} ctx={ctx(base)} />), "sign")).toContain("disabled");
  });

  it("keeps Sign swap off unless the swap's account is the connected wallet (hsk-core review)", async () => {
    const w = await walk("good");
    const live: SwapCardValues = { ...w.swap, stub: false, simulation: { status: "passed", block: "latest", reason: null } };
    const stranger = privateKeyToAccount(generatePrivateKey()).address;
    // The tools build calldata paying `account` without proof that it is the person's: the card is the gate.
    expect(checkSwap(live, w.commitment, w.payer.address, w.comparison).ok).toBe(true);
    expect(checkSwap(live, w.commitment, stranger, w.comparison).problems).toContain("The swap is for another wallet.");
    expect(checkSwap(live, w.commitment, undefined, w.comparison).ok).toBe(false);
    const html = wrap(<SwapView card={live} ctx={ctx({ commitment: w.commitment, account: stranger })} />);
    expect(button(html, "sign")).toContain("disabled");
  });

  it("says what a signature does, not that anything was settled or recorded", async () => {
    for (const outcome of ["good", "partial", "bad"] as const) {
      const w = await walk(outcome);
      const base = { commitment: w.commitment, comparison: w.comparison, payment: w.payment, account: w.payer.address };
      for (const reported of [false, true]) {
        const html = wrap(<VerdictView card={w.verdict} ctx={ctx({ ...base, reported })} />);
        expect(html).toContain("your signature decides the fee");
        expect(html).not.toMatch(/settles|settled|recorded/i);
      }
    }
  });

  it("offers to sign the verdict again after the tools refused the signature", async () => {
    const w = await walk("good");
    const base = { commitment: w.commitment, comparison: w.comparison, payment: w.payment, account: w.payer.address };
    const html = wrap(<VerdictView card={w.verdict} ctx={ctx({ ...base, reported: false, rejectedSig: `0x${"11".repeat(65)}` })} />);
    expect(html).toContain("That signature was not accepted");
    expect(button(html, "sign")).not.toContain("disabled");
    expect(wrap(<VerdictView card={w.verdict} ctx={ctx({ ...base, reported: true })} />)).toContain("You signed this verdict");
  });

  it("takes the verdict's comparison as the same one when only the key order differs (state round trip)", async () => {
    const w = await walk("partial");
    const m = w.comparison.tca!.message;
    // The signed comparison token hands the same TCA record back with its keys in another order.
    const reordered = { diffBps: m.diffBps, bestOut: m.bestOut, routeOut: m.routeOut, bestRouteHash: m.bestRouteHash, routeHash: m.routeHash, blockNumber: m.blockNumber, chainId: m.chainId };
    const verdict: VerdictCard = { ...w.verdict, comparison: { ...w.verdict.comparison, tca: { ...w.verdict.comparison.tca!, message: reordered } } };
    expect(checkVerdict(verdict, w.commitment, w.comparison, w.payment)).toEqual({ ok: true, problems: [] });
    // A different comparison is still caught.
    const other: VerdictCard = { ...w.verdict, comparison: { ...w.verdict.comparison, tca: { ...w.verdict.comparison.tca!, message: { ...m, bestOut: "1" } } } };
    expect(checkVerdict(other, w.commitment, w.comparison, w.payment).problems).toContain("The verdict used another comparison.");
  });

  it("checks a partial verdict's share against the judged shortfall, not the raw one (own-quote allowance)", async () => {
    const w = await walk("partial");
    // The buyer's own quotes beat the sale by 8 bps, but only 5 of them count against the seller (judgedDiffBps).
    expect(w.comparison.sold.diffBps).toBe(-8);
    // The best route is the buyer's own; the seller's own best is 5 bps above the sale.
    const soldOut = BigInt(w.comparison.rows[0].out!.raw);
    const rows = w.comparison.rows.map((r, i) => (i === 1 ? { ...r, source: "buyer" as const } : i === 3 ? { ...r, source: "seller" as const, out: { ...r.out!, raw: ((soldOut * 10_000n) / 9_995n).toString() } } : r));
    const comparison: ComparisonCard = { ...w.comparison, rows, sold: { ...w.comparison.sold, sellerDiffBps: -5, judgedDiffBps: -5, freshAllowance: true } };
    const share = 10_000 - 5 * 200;
    const fee = BigInt(w.commitment.fee.raw);
    const seller = (fee * BigInt(share)) / 10_000n;
    const typedData = { ...w.verdict.typedData, message: { ...w.verdict.typedData.message, sellerShareBps: share } };
    const verdict: VerdictCard = {
      ...w.verdict,
      comparison,
      sellerShareBps: share,
      seller: { ...w.verdict.seller, raw: seller.toString() },
      buyer: { ...w.verdict.buyer, raw: (fee - seller).toString() },
      typedData,
      digest: hashTypedData(toViemTypedData(typedData)),
    };
    expect(checkVerdict(verdict, w.commitment, comparison, w.payment)).toEqual({ ok: true, problems: [] });
  });

  it("labels who measured each comparison row", async () => {
    const w = await walk("good");
    const rows = w.comparison.rows.map((r, i) => ({ ...r, source: r.sold ? ("sold" as const) : i === 1 ? ("seller" as const) : ("buyer" as const) }));
    const html = renderToStaticMarkup(<ComparisonView card={{ ...w.comparison, rows }} ctx={ctx({ commitment: w.commitment })} />);
    expect(html).toContain("Sold · ");
    expect(html).toContain("Seller · ");
    expect(html).toContain("Yours · ");
  });

  it("counts the judged shortfall again from the rows and stops a comparison that does not add up", async () => {
    const w = await walk("partial");
    // Sold -8 against the best overall; the seller's own routes are the sold one and one 2 bps under it.
    const rows = w.comparison.rows.map((r, i) => ({ ...r, source: r.sold ? ("sold" as const) : i === 3 ? ("seller" as const) : ("buyer" as const) }));
    const soldOut = BigInt(rows[0].out!.raw);
    rows[3] = { ...rows[3], out: { ...rows[3].out!, raw: ((soldOut * 9_998n) / 10_000n).toString() } };
    // Seller's own best is the sold route: sellerDiffBps 0, judged = min(0, min(0, -8 + 10)) = 0.
    const ok: ComparisonCard = { ...w.comparison, rows, sold: { ...w.comparison.sold, verdict: "best", noiseBand: false, sellerDiffBps: 0, judgedDiffBps: 0, freshAllowance: true } };
    expect(checkComparison(ok, w.commitment).problems).toEqual([]);
    const wrong: ComparisonCard = { ...ok, sold: { ...ok.sold, judgedDiffBps: -1 } };
    expect(checkComparison(wrong, w.commitment).problems).toContain("The judged shortfall does not add up from the rows.");
  });

  describe("record on HashKey Chain", () => {
    // The record contract deployed on HashKey Chain (hsk/README.md).
    const ESCROW177 = "0x321dB6a8b9eB320c761a8f801FE4757e60f2484A" as Hex;
    async function readyRecord() {
      const w = await walk("good");
      const m = w.verdict.typedData.message as Record<string, unknown>;
      const t = m.tca as Record<string, unknown>;
      const signature = await w.payer.signTypedData(toViemTypedData(w.verdict.typedData));
      const zero = `0x${"0".repeat(64)}` as Hex;
      const data = encodeFunctionData({
        abi: RECORD_ABI,
        functionName: "record",
        args: [
          {
            orderId: m.orderId as Hex,
            buyer: m.buyer as Hex,
            promiseHash: m.promiseHash as Hex,
            settlementChainId: BigInt(String(m.settlementChainId)),
            escrow: m.escrow as Hex,
            kind: Number(m.kind),
            sellerShareBps: Number(m.sellerShareBps),
            tca: {
              chainId: BigInt(String(t.chainId)),
              blockNumber: BigInt(String(t.blockNumber)),
              routeHash: t.routeHash as Hex,
              bestRouteHash: t.bestRouteHash as Hex,
              routeOut: BigInt(String(t.routeOut)),
              bestOut: BigInt(String(t.bestOut)),
              diffBps: Number(t.diffBps),
            },
          },
          signature,
          "HSP QA simulated",
          zero,
        ],
      });
      const card: SettleCard = {
        kind: "settle_and_record",
        signer: { address: w.payer.address, verified: true },
        settle: { chain: { id: 11155111, name: "Ethereum Sepolia" }, escrow: null, status: "simulated", tx: null },
        record: { chain: { id: 177, name: "HashKey Chain" }, escrow: ESCROW177, status: "ready", settlementNetwork: "HSP QA simulated", settlementTx: zero, tx: { to: ESCROW177, data, value: "0" } },
        mode: w.verdict.mode,
        badges: [],
      };
      return { w, card };
    }

    it("passes a record call that carries exactly the signed verdict, sent by its buyer to the escrow", async () => {
      const { w, card } = await readyRecord();
      expect(checkRecord(card, w.verdict, w.payer.address)).toEqual({ ok: true, problems: [] });
      const other = privateKeyToAccount(generatePrivateKey()).address;
      expect(checkRecord(card, w.verdict, other).ok).toBe(false);
      expect(checkRecord({ ...card, record: { ...card.record, tx: { ...card.record.tx!, to: other } } }, w.verdict, w.payer.address).ok).toBe(false);
      expect(checkRecord({ ...card, record: { ...card.record, tx: { ...card.record.tx!, value: "1" } } }, w.verdict, w.payer.address).ok).toBe(false);
      const otherVerdict: VerdictCard = { ...w.verdict, typedData: { ...w.verdict.typedData, message: { ...w.verdict.typedData.message, sellerShareBps: 1 } } };
      expect(checkRecord(card, otherVerdict, w.payer.address).ok).toBe(false);
      expect(checkRecord({ ...card, record: { ...card.record, status: "not_deployed", tx: null } }, w.verdict, w.payer.address).ok).toBe(false);
      // The tool's own escrow field cannot vouch for the target: another contract named in both places is refused.
      expect(checkRecord({ ...card, record: { ...card.record, escrow: other, tx: { ...card.record.tx!, to: other } } }, w.verdict, w.payer.address).ok).toBe(false);
    });

    it("offers Check again after a failed simulation, and says what sending costs and leaves behind", async () => {
      const base = { hasAccount: true, checkOk: true, onChain: true, sending: false, done: false };
      expect(recordButton({ ...base, sim: "failed" })).toEqual({ kind: "recheck", label: "Check again", disabled: false });
      expect(recordButton({ ...base, sim: "passed" })).toEqual({ kind: "send", label: "Send record", disabled: false });
      expect(recordButton({ ...base, sim: "pending" })).toMatchObject({ kind: "send", disabled: true });
      expect(recordButton({ ...base, sim: "passed", onChain: false })).toMatchObject({ kind: "switch" });
      expect(recordButton({ ...base, sim: "passed", hasAccount: false })).toMatchObject({ kind: "connect" });
      expect(recordButton({ ...base, sim: "failed", checkOk: false })).toMatchObject({ kind: "send", disabled: true });
      // A record sent but not confirmed in time: never offer to send again, only to read its receipt again.
      expect(recordButton({ ...base, sim: "passed", unconfirmed: true })).toEqual({ kind: "receipt", label: "Check receipt again", disabled: false });
      expect(recordButton({ ...base, sim: "failed", unconfirmed: true })).toMatchObject({ kind: "receipt" });
      const { w, card } = await readyRecord();
      const note = recordNote(card);
      expect(note).toContain("HashKey Chain gas");
      expect(note).toContain("once per order and buyer");
      expect(note).toContain("zero settlement hash");
      const live = recordNote({ ...card, record: { ...card.record, settlementTx: `0x${"ab".repeat(32)}` } });
      expect(live).not.toContain("zero settlement hash");
      expect(wrap(<SettleView card={card} ctx={ctx({ verdict: w.verdict, account: w.payer.address })} />)).toContain("HashKey Chain gas");
    });

    it("shows Send record off until its simulation passes, and only for a ready record", async () => {
      const { w, card } = await readyRecord();
      const html = wrap(<SettleView card={card} ctx={ctx({ verdict: w.verdict, account: w.payer.address })} />);
      expect(button(html, "send-record")).toContain("disabled");
      const notReady = wrap(<SettleView card={{ ...card, record: { ...card.record, status: "not_deployed", tx: null } }} ctx={ctx({ verdict: w.verdict, account: w.payer.address })} />);
      expect(button(notReady, "send-record")).toBe("");
    });
  });

  it("keeps the swap from being signed again while a sent step has no receipt", () => {
    const base = { hasAccount: true, onBase: true, passed: true, unconfirmed: false };
    expect(swapPrerequisite(base)).toBeNull();
    expect(swapPrerequisite({ ...base, unconfirmed: true })).toEqual({ kind: "receipt", label: "Check receipt again" });
    expect(swapPrerequisite({ ...base, unconfirmed: true, onBase: false })).toEqual({ kind: "receipt", label: "Check receipt again" });
    expect(swapPrerequisite({ ...base, onBase: false })).toEqual({ kind: "switch", label: "Switch to Base" });
    expect(swapPrerequisite({ ...base, hasAccount: false })).toEqual({ kind: "connect", label: "Connect wallet" });
  });
});
