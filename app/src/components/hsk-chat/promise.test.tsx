import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hashTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { WagmiProvider } from "wagmi";
import { makeWagmiConfig } from "@/components/wallet/config";
import { checkComparison, checkUncompared, checkVerdict, diffBps, expectedVerdict, promiseResult } from "@/lib/hsk-chat/checks";
import { modelView, SYSTEM } from "@/lib/hsk-chat/chat-server";
import { runStubTool } from "@/lib/hsk-chat/stub-tools";
import { toViemTypedData } from "@/lib/hsk-chat/typed-data";
import type { ComparisonCard, Hex, OffersCard, PaymentCard, ToolAnswer, TypedData, Uncompared, VerdictCard } from "@/lib/hsk-chat/types";
import { comparisonPill, ComparisonView, UncomparedView, VerdictView, type CardContext } from "./cards";

/*
  The promised output, counted again by the cards: the promisedOut of
  the promise whose hash was shown before paying against what the sold route gave in the comparison's own row,
  2 bps allowed. A broken promise is a refund whatever the route's rank, and
  a tool answer that says otherwise keeps the sign button off.
*/

const wrap = (node: ReactNode) =>
  renderToStaticMarkup(
    <WagmiProvider config={makeWagmiConfig()}>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </WagmiProvider>,
  );
const button = (html: string, action: string) => html.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`))?.[0] ?? "";
const ctx = (over: Partial<CardContext>): CardContext => ({ reported: false, chatBusy: false, openWallet: () => {}, report: () => {}, ...over });

type Walked = { account: Hex; commitment: OffersCard; payment: PaymentCard; comparison: ComparisonCard; verdict: VerdictCard };

/** An honest seller's flow, up to the verdict card. */
async function walk(): Promise<Walked> {
  const payer = privateKeyToAccount(generatePrivateKey());
  const c = await runStubTool("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }, undefined, { outcome: "good" });
  if (!c.ok) throw new Error(c.message);
  const commitmentId = c.commitmentId as string;
  let state = { ...(c as { state: Record<string, string> }).state };
  const run = async (name: string, args: Record<string, unknown>) => {
    const a = (await runStubTool(name, { commitmentId, ...args, state })) as unknown as Record<string, unknown> & { state?: Record<string, string> };
    state = { ...state, ...(a.state ?? {}) };
    return a;
  };
  const payment = (await run("hsp_pay", {})).card as PaymentCard;
  const prep = (await run("hsp_prepare", { flowId: payment.flowId, payer: payer.address })) as unknown as { typedData: TypedData };
  const signature = await payer.signTypedData(toViemTypedData(prep.typedData));
  const fin = (await run("hsp_finalize", { flowId: payment.flowId, signature })) as unknown as { confirm: unknown };
  await run("hsp_submit", { flowId: payment.flowId, confirmed: fin.confirm });
  await run("hsp_status", { flowId: payment.flowId });
  const comparison = (await run("verify_best_execution", {})).card as ComparisonCard;
  const verdict = (await run("verdict", {})).card as VerdictCard;
  return { account: payer.address, commitment: { ...(c.card as OffersCard), commitmentId }, payment, comparison, verdict };
}

const weth = (raw: bigint) => ({ raw: raw.toString(), formatted: raw.toString(), token: "WETH" });
const sign = (v: VerdictCard, m: Record<string, unknown>): VerdictCard => {
  const typedData = { ...v.typedData, message: { ...v.typedData.message, ...m } };
  return { ...v, typedData, digest: hashTypedData(toViemTypedData(typedData)) };
};

/** The offers card with the chosen seller's promise hash set. */
const withHash = (c: OffersCard, promiseHash: Hex): OffersCard => ({ ...c, promiseHash, offers: c.offers.map((o) => (o.status === "chosen" ? { ...o, promiseHash } : o)) });

/** The same flow with the seller having signed `bps` more than its route gave (negative: less). The rows do not change. */
function promising(w: Walked, bps: bigint, over: { raw?: bigint } = {}): Walked & { out: bigint; promised: bigint } {
  const out = BigInt(w.comparison.rows.find((r) => r.sold)!.out!.raw);
  const promised = over.raw ?? (out * (10_000n + bps)) / 10_000n;
  const promiseDoc = { ...w.comparison.promiseDoc, message: { ...w.comparison.promiseDoc.message, promisedOut: promised.toString() } };
  const promiseHash = hashTypedData(toViemTypedData(promiseDoc));
  const short = diffBps(out, promised);
  const kept = short >= -2;
  const commitment: OffersCard = withHash(w.commitment, promiseHash);
  const comparison: ComparisonCard = { ...w.comparison, promiseDoc, promiseHash, promise: { promised: weth(promised), measured: weth(out), shortBps: short, kept, noiseBand: kept && short < 0 } };
  const fee = BigInt(commitment.fee.raw);
  const share = kept ? 10_000 : 0;
  const base: VerdictCard = {
    ...w.verdict,
    comparison,
    promiseKept: kept,
    verdict: kept ? "buy" : "refund",
    sellerShareBps: share,
    seller: { ...w.verdict.seller, raw: kept ? fee.toString() : "0", formatted: kept ? "0.1" : "0" },
    buyer: { ...w.verdict.buyer, raw: kept ? "0" : fee.toString(), formatted: kept ? "0" : "0.1" },
    why: { promise: "PROMISE SENTENCE", bestExecution: "BEST SENTENCE" },
  };
  return { ...w, commitment, comparison, verdict: sign(base, { promiseHash, kind: kept ? 0 : 2, sellerShareBps: share }), out, promised };
}

describe("the promised output, counted again", { timeout: 30_000 }, () => {
  it("offers a refund to sign when the route was the best but the promise was broken", async () => {
    const w = promising(await walk(), 50n);
    expect(w.comparison.sold.verdict).toBe("best");
    expect(promiseResult(w.comparison, w.commitment)).toMatchObject({ kept: false, shortBps: -50 });
    expect(expectedVerdict(w.comparison, w.commitment)).toBe("refund");
    expect(checkComparison(w.comparison, w.commitment)).toEqual({ ok: true, problems: [] });
    expect(checkVerdict(w.verdict, w.commitment, w.comparison, w.payment)).toEqual({ ok: true, problems: [] });
    const html = wrap(<VerdictView card={w.verdict} ctx={ctx({ ...w, account: w.account })} />);
    expect(button(html, "sign")).not.toContain("disabled");
    expect(html).toContain("PROMISE SENTENCE");
    expect(html).toContain("BEST SENTENCE");
    expect(html).toContain("refund: waiting for your signature");
    expect(wrap(<VerdictView card={w.verdict} ctx={ctx({ ...w, account: w.account, reported: true })} />)).not.toContain("waiting for your signature");
  });

  it("stops a tool answer that says kept when the rows say broken", async () => {
    const w = promising(await walk(), 50n);
    const lied: ComparisonCard = { ...w.comparison, promise: { ...w.comparison.promise, kept: true, shortBps: 0 } };
    expect(checkComparison(lied, w.commitment).problems).toContain("The promise result does not match the rows.");
    const buy = sign({ ...w.verdict, comparison: lied, promiseKept: true, verdict: "buy", sellerShareBps: 10_000, seller: w.verdict.buyer, buyer: w.verdict.seller }, { kind: 0, sellerShareBps: 10_000 });
    const check = checkVerdict(buy, w.commitment, lied, w.payment);
    expect(check.problems).toContain("The comparison says refund, the verdict says buy.");
    expect(button(wrap(<VerdictView card={buy} ctx={ctx({ ...w, comparison: lied, account: w.account })} />), "sign")).toContain("disabled");
    // Nor does a verdict that only words it otherwise.
    expect(checkVerdict({ ...w.verdict, promiseKept: true }, w.commitment, w.comparison, w.payment).problems).toContain("The verdict says otherwise about the promise.");
  });

  it("also stops a refund for a promise that was kept", async () => {
    const w = promising(await walk(), 0n);
    expect(checkVerdict(w.verdict, w.commitment, w.comparison, w.payment)).toEqual({ ok: true, problems: [] });
    const fee = BigInt(w.commitment.fee.raw).toString();
    const refund = sign({ ...w.verdict, verdict: "refund", sellerShareBps: 0, seller: { ...w.verdict.seller, raw: "0" }, buyer: { ...w.verdict.buyer, raw: fee } }, { kind: 2, sellerShareBps: 0 });
    expect(checkVerdict(refund, w.commitment, w.comparison, w.payment).ok).toBe(false);
  });

  it("allows exactly 2 bps, rounding any shortfall up, and nothing more", async () => {
    const w = await walk();
    const out = BigInt(w.comparison.rows.find((r) => r.sold)!.out!.raw);
    // The largest promise that is still at most 2 bps above what the route gave.
    const limit = (out * 10_000n) / 9_998n;
    const at = promising(w, 0n, { raw: limit });
    expect(promiseResult(at.comparison, at.commitment)).toMatchObject({ kept: true, shortBps: -2 });
    expect(checkVerdict(at.verdict, at.commitment, at.comparison, at.payment)).toEqual({ ok: true, problems: [] });
    const over = promising(w, 0n, { raw: limit + 1n });
    expect(promiseResult(over.comparison, over.commitment)).toMatchObject({ kept: false, shortBps: -3 });
    expect(expectedVerdict(over.comparison, over.commitment)).toBe("refund");
    const more = promising(w, -30n);
    expect(promiseResult(more.comparison, more.commitment)).toMatchObject({ kept: true, shortBps: 0 });
  });

  it("closes when there is nothing to count from", async () => {
    const w = promising(await walk(), 0n);
    for (const raw of ["", "0", "-1", "1.5", "0x10", undefined]) {
      const doc = { ...w.comparison.promiseDoc, message: { ...w.comparison.promiseDoc.message, promisedOut: raw } };
      for (const promiseDoc of [doc, undefined]) {
        const comparison = { ...w.comparison, promiseDoc } as unknown as ComparisonCard;
        expect(promiseResult(comparison, w.commitment)).toBeNull();
        expect(checkComparison(comparison, w.commitment).ok).toBe(false);
        expect(checkVerdict(w.verdict, w.commitment, comparison, w.payment).ok).toBe(false);
      }
    }
    const before = { ...w.comparison, promise: undefined } as unknown as ComparisonCard;
    expect(checkComparison(before, w.commitment).problems).toContain("The comparison does not say whether the promise was kept.");
    expect(checkVerdict(w.verdict, w.commitment, before, w.payment).ok).toBe(false);
  });

  it("takes only the promise whose hash was shown before paying", async () => {
    const w = promising(await walk(), 50n);
    const shown = w.comparison.promiseDoc;
    // Opened with a lower amount than the one sealed before paying, whatever hash the comparison itself names.
    const lower = { ...shown, message: { ...shown.message, promisedOut: w.out.toString() } };
    const lowerHash = hashTypedData(toViemTypedData(lower));
    for (const c of [
      { ...w.comparison, promiseDoc: lower },
      { ...w.comparison, promiseDoc: lower, promiseHash: lowerHash },
    ]) {
      expect(promiseResult(c, w.commitment)).toBeNull();
      expect(checkComparison(c, w.commitment).problems).toContain("The promise is not the one shown before paying.");
      expect(checkVerdict(w.verdict, w.commitment, c, w.payment).ok).toBe(false);
    }
  });

  it("hashes the promise by its own type, so an answer cannot leave a field out of the hash", async () => {
    const w = promising(await walk(), 50n);
    // Sealed before paying: a document whose named type has no promisedOut. Any amount could be put in after paying.
    const types = { BestExecutionPromise: w.comparison.promiseDoc.types.BestExecutionPromise.filter((f) => f.name !== "promisedOut") };
    const promiseDoc = { ...w.comparison.promiseDoc, types, message: { ...w.comparison.promiseDoc.message, promisedOut: w.out.toString() } };
    const promiseHash = hashTypedData(toViemTypedData(promiseDoc));
    const commitment = withHash(w.commitment, promiseHash);
    const comparison: ComparisonCard = { ...w.comparison, promiseDoc, promiseHash };
    expect(promiseResult(comparison, commitment)).toBeNull();
    expect(checkComparison(comparison, commitment).ok).toBe(false);
  });

  it("reads every term of the opened promise against what was shown before paying", async () => {
    const w = promising(await walk(), 0n);
    for (const change of [{ toleranceBps: 500 }, { sellToken: w.commitment.buy.address }, { chainId: "1" }, { blockNumber: "1" }, { sellAmount: "1" }, { expiresAt: "1" }, { seller: w.account }, { routeHash: `0x${"ab".repeat(32)}` }]) {
      const promiseDoc = { ...w.comparison.promiseDoc, message: { ...w.comparison.promiseDoc.message, ...change } };
      const promiseHash = hashTypedData(toViemTypedData(promiseDoc));
      expect(checkComparison({ ...w.comparison, promiseDoc, promiseHash }, withHash(w.commitment, promiseHash)).ok, Object.keys(change)[0]).toBe(false);
    }
    expect(checkComparison({ ...w.comparison, seller: { ...w.comparison.seller, id: "someone" } }, w.commitment).problems).toContain("The promise is another seller's.");
  });

  it("offers the refund when the sold route reverted at the block", async () => {
    const w = promising(await walk(), 0n);
    const best = w.comparison.rows[1];
    const rows = w.comparison.rows.map((r) => (r.sold ? { ...r, out: null, diffBps: null, verdict: "reverted" as const } : r));
    // What the tools write for it: nothing received, -10000 against the best.
    const message = { ...w.comparison.tca!.message, routeOut: "0", bestOut: best.out!.raw, bestRouteHash: best.routeHash, diffBps: -10_000 };
    const comparison: ComparisonCard = {
      ...w.comparison,
      rows,
      best: { label: best.label, routeHash: best.routeHash, out: best.out! },
      promise: { ...w.comparison.promise, measured: null, shortBps: null, kept: false, noiseBand: false },
      sold: { verdict: "reverted", rawVerdict: "reverted", diffBps: null, sellerDiffBps: null, judgedDiffBps: null, freshAllowance: false, noiseBand: false },
      tca: { ...w.comparison.tca!, message },
    };
    expect(checkComparison(comparison, w.commitment)).toEqual({ ok: true, problems: [] });
    expect(expectedVerdict(comparison, w.commitment)).toBe("refund");
    const fee = BigInt(w.commitment.fee.raw).toString();
    const verdict = sign(
      { ...w.verdict, comparison, promiseKept: false, verdict: "refund", sellerShareBps: 0, seller: { ...w.verdict.seller, raw: "0" }, buyer: { ...w.verdict.buyer, raw: fee } },
      { kind: 2, sellerShareBps: 0, tca: message },
    );
    expect(checkVerdict(verdict, w.commitment, comparison, w.payment)).toEqual({ ok: true, problems: [] });
    // A received amount in the record for a route that reverted is not accepted.
    expect(checkComparison({ ...comparison, tca: { ...comparison.tca!, message: { ...message, routeOut: "1" } } }, w.commitment).ok).toBe(false);
  });

  it("draws the promise and what the route gave, and never calls a broken promise Best", async () => {
    const broken = promising(await walk(), 50n);
    const html = renderToStaticMarkup(<ComparisonView card={broken.comparison} ctx={ctx({ commitment: broken.commitment })} />);
    expect(html).toContain("Promise broken");
    expect(html).toContain("broken: promised");
    expect(html).toContain("50 bps less than promised");
    expect(comparisonPill(broken.comparison, broken.commitment)).toBe("Promise broken");
    // Even when the answer itself says kept.
    expect(comparisonPill({ ...broken.comparison, promise: { ...broken.comparison.promise, kept: true } }, broken.commitment)).toBe("Promise broken");
    const kept = promising(await walk(), 0n);
    expect(renderToStaticMarkup(<ComparisonView card={kept.comparison} ctx={ctx({ commitment: kept.commitment })} />)).toContain("kept: promised");
  });

  it("tells the model whether the promise was kept, only as a status", async () => {
    const w = promising(await walk(), 50n);
    expect(modelView({ ok: true, card: w.comparison } as unknown as ToolAnswer)).toMatchObject({ promiseKept: false });
    const view = modelView({ ok: true, card: w.verdict } as unknown as ToolAnswer);
    expect(view).toMatchObject({ verdict: "refund", promiseKept: false });
    expect(JSON.stringify(view)).not.toContain("SENTENCE");
    expect(SYSTEM).toContain("promiseKept");
  });
});

describe("the route's rank, counted again", { timeout: 30_000 }, () => {
  /** Rows at the given outs in bps under 10^16: the sold one, one of the seller's others, one of the buyer's own. */
  function ranked(w: Walked, sold: number, seller: number, buyer: number, said: Partial<ComparisonCard["sold"]> = {}): { c: ComparisonCard; commitment: OffersCard } {
    const at = (bps: number) => weth((10n ** 18n * BigInt(10_000 - bps)) / 10_000n);
    const base = w.comparison.rows;
    const outs = [sold, seller, buyer, 50];
    const sources = ["sold", "seller", "buyer", "buyer"] as const;
    const rows = base.map((r, i) => ({ ...r, sold: i === 0, source: sources[i], out: at(outs[i]), verdict: "best" as const }));
    const top = outs.indexOf(Math.min(...outs));
    const bestOut = BigInt(rows[top].out!.raw);
    for (const r of rows) r.diffBps = diffBps(BigInt(r.out!.raw), bestOut);
    const out = BigInt(rows[0].out!.raw);
    const sellerBest = BigInt(at(Math.min(sold, seller)).raw);
    const sellerDiffBps = diffBps(out, sellerBest);
    const d = rows[0].diffBps!;
    const judged = Math.min(sellerDiffBps, Math.min(0, d + 10));
    const tol = w.commitment.toleranceBps;
    const noiseBand = judged < 0 && judged >= -2;
    const verdict = judged === 0 || noiseBand ? "best" : judged >= -tol ? "within_tolerance" : "worse";
    const comparison: ComparisonCard = {
      ...w.comparison,
      rows,
      best: { label: rows[top].label, routeHash: rows[top].routeHash, out: rows[top].out! },
      promise: { promised: weth(out), measured: rows[0].out!, shortBps: 0, kept: true, noiseBand: false },
      sold: { verdict, rawVerdict: "best", diffBps: d, sellerDiffBps, judgedDiffBps: judged, freshAllowance: judged !== d, noiseBand, ...said },
      tca: { ...w.comparison.tca!, message: { ...w.comparison.tca!.message, routeOut: rows[0].out!.raw, bestOut: bestOut.toString(), bestRouteHash: rows[top].routeHash, diffBps: d } },
    };
    // Promised exactly what the sold row gave, so only the rank is in question.
    const p = promising({ ...w, comparison }, 0n, { raw: out });
    return { c: p.comparison, commitment: p.commitment };
  }

  it("counts best, within tolerance and worse from the rows, with the noise band and the own-quote allowance", async () => {
    const w = await walk();
    for (const [sold, seller, buyer, verdict] of [
      [0, 5, 5, "buy"],
      [0, 5, 0, "buy"],
      [2, 0, 0, "buy"], // within 2 bps noise
      [3, 0, 0, "partial"],
      [10, 0, 0, "partial"],
      [11, 0, 0, "refund"],
      [12, 12, 0, "buy"], // one of the buyer's own quotes 12 better: 10 allowed, 2 is noise
      [16, 16, 0, "partial"],
      [25, 25, 0, "refund"],
    ] as const) {
      const { c, commitment } = ranked(w, sold, seller, buyer);
      expect(checkComparison(c, commitment), `${sold}/${seller}/${buyer}`).toEqual({ ok: true, problems: [] });
      expect(expectedVerdict(c, commitment), `${sold}/${seller}/${buyer}`).toBe(verdict);
    }
  });

  it("does not take the answer's word for the rank", async () => {
    const w = await walk();
    const { c: honest, commitment } = ranked(w, 40, 0, 0);
    expect(expectedVerdict(honest, commitment)).toBe("refund");
    for (const said of [
      { verdict: "best" },
      { verdict: "best", judgedDiffBps: 0 },
      { verdict: "best", judgedDiffBps: 0, sellerDiffBps: 0, noiseBand: true },
      { verdict: "within_tolerance" },
      { verdict: "best", judgedDiffBps: undefined },
    ] as Array<Partial<ComparisonCard["sold"]>>) {
      const { c: lied } = ranked(w, 40, 0, 0, said);
      expect(expectedVerdict(lied, commitment)).toBe("refund");
      expect(checkComparison(lied, commitment).problems).toContain("The sold route's rank does not follow from the rows.");
    }
  });

  it("closes a comparison that does not say who measured each row, or names another tolerance", async () => {
    const w = await walk();
    const { c, commitment } = ranked(w, 40, 0, 0);
    const without = (i: number): ComparisonCard => ({ ...c, sold: { ...c.sold, verdict: "best", judgedDiffBps: 0 }, rows: c.rows.map((r, j) => (j === i ? { ...r, source: undefined } : r)) });
    for (const lied of [without(0), without(1), without(2), { ...c, rows: c.rows.map((r) => ({ ...r, source: undefined })) }]) {
      expect(checkComparison(lied, commitment).problems).toContain("The sold route's rank cannot be counted from the rows.");
      expect(expectedVerdict(lied, commitment)).toBe("refund");
    }
    // Two sold rows.
    expect(checkComparison({ ...c, rows: c.rows.map((r, i) => (i === 1 ? { ...r, sold: true, source: "sold" as const } : r)) }, commitment).ok).toBe(false);
    const wide = { ...c, toleranceBps: 500, sold: { ...c.sold, verdict: "within_tolerance" as const } };
    expect(checkComparison(wide, commitment).problems).toContain("The comparison uses another tolerance than the promise.");
    expect(expectedVerdict(wide, commitment)).toBe("refund");
    // The number drawn before paying cannot widen the hashed promise's own tolerance either.
    expect(expectedVerdict(wide, { ...commitment, toleranceBps: 500 })).toBe("refund");
    expect(checkComparison(wide, { ...commitment, toleranceBps: 500 }).ok).toBe(false);
  });

  it("closes a comparison with none of the buyer's own routes in it", async () => {
    const w = await walk();
    const { c, commitment } = ranked(w, 0, 0, 5);
    expect(checkComparison(c, commitment).ok).toBe(true);
    const sellerOnly = { ...c, rows: c.rows.map((r) => (r.source === "buyer" ? { ...r, source: "seller" as const } : r)) };
    const reverted = { ...c, rows: c.rows.map((r) => (r.source === "buyer" ? { ...r, out: null, diffBps: null, verdict: "reverted" as const } : r)) };
    const nothing = { ...c, rows: c.rows.map((r) => (r.source === "buyer" ? { ...r, out: weth(0n), diffBps: -10_000, verdict: "worse" as const } : r)) };
    for (const lied of [sellerOnly, reverted, nothing]) {
      expect(checkComparison(lied, commitment).problems).toContain("The sold route's rank cannot be counted from the rows.");
      expect(expectedVerdict(lied, commitment)).toBe("refund");
    }
  });
});

describe("which rows count", { timeout: 30_000 }, () => {
  const reverted = (r: ComparisonCard["rows"][number]) => ({ ...r, out: null, diffBps: null, verdict: "reverted" as const });
  const nothing = (r: ComparisonCard["rows"][number]) => ({ ...r, out: weth(0n), diffBps: -10_000, verdict: "worse" as const });
  const uncomparedOf = (c: ComparisonCard): Uncompared => ({ promiseDoc: c.promiseDoc, promiseHash: c.promiseHash, seller: c.seller, route: c.route!, blockNumber: c.blockNumber, rows: c.rows, promise: c.promise });

  it("counts a row only when it gave something: two that did are no comparison for a promise that was kept", async () => {
    const w = promising(await walk(), 0n);
    for (const drop of [reverted, nothing]) {
      // Sold and one of the buyer's own gave something; the other two did not.
      const rows = w.comparison.rows.map((r, i) => (i === 1 || i === 3 ? drop(r) : r));
      const best = rows.filter((r) => r.out).reduce((a, b) => (BigInt(b.out!.raw) > BigInt(a.out!.raw) ? b : a));
      const c: ComparisonCard = { ...w.comparison, rows, best: { label: best.label, routeHash: best.routeHash, out: best.out! }, tca: { ...w.comparison.tca!, message: { ...w.comparison.tca!.message, bestRouteHash: best.routeHash } } };
      expect(checkComparison(c, w.commitment).problems).toContain("Fewer than three routes gave something.");
      expect(checkVerdict(w.verdict, w.commitment, c, w.payment).ok).toBe(false);
    }
  });

  it("lets a broken promise be refunded however few rows are left, none of the buyer's own among them", async () => {
    const w = promising(await walk(), 50n);
    for (const rows of [
      [w.comparison.rows[0]],
      [w.comparison.rows[0], nothing(w.comparison.rows[2]), reverted(w.comparison.rows[3])],
      // Not even who measured the others is needed: nothing is ranked.
      w.comparison.rows.map((r) => ({ ...r, source: undefined })),
    ]) {
      const best = rows.filter((r) => r.out).reduce((a, b) => (BigInt(b.out!.raw) > BigInt(a.out!.raw) ? b : a));
      const d = diffBps(w.out, BigInt(best.out!.raw));
      const message = { ...w.comparison.tca!.message, bestRouteHash: best.routeHash, bestOut: best.out!.raw, diffBps: d };
      const c: ComparisonCard = {
        ...w.comparison,
        rows: rows.map((r) => (r.sold ? { ...r, diffBps: d } : r)),
        best: { label: best.label, routeHash: best.routeHash, out: best.out! },
        sold: { ...w.comparison.sold, diffBps: d, sellerDiffBps: null, judgedDiffBps: null },
        tca: { ...w.comparison.tca!, message },
      };
      expect(checkComparison(c, w.commitment)).toEqual({ ok: true, problems: [] });
      const verdict = sign({ ...w.verdict, comparison: c }, { tca: message });
      expect(checkVerdict(verdict, w.commitment, c, w.payment)).toEqual({ ok: true, problems: [] });
      // The seller still gets nothing: a share is refused.
      expect(checkVerdict(sign({ ...verdict, verdict: "partial", sellerShareBps: 5_000 }, { kind: 1, sellerShareBps: 5_000 }), w.commitment, c, w.payment).ok).toBe(false);
    }
  });

  it("refunds a sold route that gave nothing", async () => {
    const w = promising(await walk(), 0n);
    const best = w.comparison.rows[1];
    const message = { ...w.comparison.tca!.message, routeOut: "0", bestOut: best.out!.raw, bestRouteHash: best.routeHash, diffBps: -10_000 };
    const c: ComparisonCard = {
      ...w.comparison,
      rows: w.comparison.rows.map((r) => (r.sold ? nothing(r) : r)),
      best: { label: best.label, routeHash: best.routeHash, out: best.out! },
      promise: { ...w.comparison.promise, measured: weth(0n), shortBps: -10_000, kept: false, noiseBand: false },
      sold: { ...w.comparison.sold, verdict: "worse", rawVerdict: "worse", diffBps: -10_000, sellerDiffBps: null, judgedDiffBps: null, noiseBand: false },
      tca: { ...w.comparison.tca!, message },
    };
    expect(checkComparison(c, w.commitment)).toEqual({ ok: true, problems: [] });
    expect(expectedVerdict(c, w.commitment)).toBe("refund");
  });

  it("draws a broken promise where no route gave anything, without a record to sign", async () => {
    const w = promising(await walk(), 0n);
    const c: ComparisonCard = {
      ...w.comparison,
      rows: w.comparison.rows.map(reverted),
      best: null,
      tca: null,
      promise: { ...w.comparison.promise, measured: null, shortBps: null, kept: false, noiseBand: false },
      sold: { ...w.comparison.sold, verdict: "reverted", rawVerdict: "reverted", diffBps: null, sellerDiffBps: null, judgedDiffBps: null, noiseBand: false },
    };
    expect(checkComparison(c, w.commitment)).toEqual({ ok: true, problems: [] });
    expect(renderToStaticMarkup(<ComparisonView card={c} ctx={ctx({ commitment: w.commitment })} />)).toContain("Promise broken");
    // Nothing to sign from it, and a best or a record that no row gives is not accepted, nor a missing one that rows do give.
    expect(checkVerdict(w.verdict, w.commitment, c, w.payment).ok).toBe(false);
    expect(checkComparison({ ...c, best: w.comparison.best }, w.commitment).ok).toBe(false);
    expect(checkComparison({ ...c, tca: w.comparison.tca }, w.commitment).ok).toBe(false);
    for (const gone of [{ best: null }, { tca: null }, { best: null, tca: null }]) expect(checkComparison({ ...w.comparison, ...gone }, w.commitment).ok).toBe(false);
  });

  it("says a kept promise cannot be compared, and counts that itself", async () => {
    const w = promising(await walk(), 0n);
    const few = uncomparedOf({ ...w.comparison, rows: w.comparison.rows.map((r, i) => (i >= 2 ? reverted(r) : r)) });
    const noBuyer = uncomparedOf({ ...w.comparison, rows: w.comparison.rows.map((r) => (r.source === "buyer" ? { ...r, source: "seller" as const } : r)) });
    for (const u of [few, noBuyer]) expect(checkUncompared(u, w.commitment)).toEqual({ ok: true, problems: [] });
    const html = renderToStaticMarkup(<UncomparedView card={few} message="TOOL MESSAGE" commitment={w.commitment} />);
    expect(html).toContain("Cannot be compared");
    expect(html).toContain("TOOL MESSAGE");
    expect(html).not.toContain("<button");
    // There was enough, or the promise was broken: the answer should have been a verdict.
    expect(checkUncompared(uncomparedOf(w.comparison), w.commitment).problems).toContain("There was enough to compare, but no verdict was made.");
    const broken = promising(await walk(), 50n);
    const b = uncomparedOf({ ...broken.comparison, rows: broken.comparison.rows.slice(0, 2) });
    expect(checkUncompared(b, broken.commitment).problems).toContain("The promise was broken, but no refund was made.");
    // And it is the promise that was paid for.
    expect(checkUncompared({ ...few, promise: { ...few.promise, kept: false } }, w.commitment).ok).toBe(false);
    expect(checkUncompared({ ...few, blockNumber: "1" }, w.commitment).ok).toBe(false);
    expect(checkUncompared({ ...few, promiseDoc: broken.comparison.promiseDoc, promiseHash: broken.comparison.promiseHash }, w.commitment).ok).toBe(false);
    expect(checkUncompared(few, undefined).ok).toBe(false);
  });
});
