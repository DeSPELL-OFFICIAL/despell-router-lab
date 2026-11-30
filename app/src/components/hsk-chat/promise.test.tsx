import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hashTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { WagmiProvider } from "wagmi";
import { makeWagmiConfig } from "@/components/wallet/config";
import { checkComparison, checkVerdict, diffBps, expectedVerdict, promiseResult } from "@/lib/hsk-chat/checks";
import { modelView, SYSTEM } from "@/lib/hsk-chat/chat-server";
import { runStubTool } from "@/lib/hsk-chat/stub-tools";
import { toViemTypedData } from "@/lib/hsk-chat/typed-data";
import type { CommitmentCard, ComparisonCard, Hex, PaymentCard, ToolAnswer, TypedData, VerdictCard } from "@/lib/hsk-chat/types";
import { comparisonPill, ComparisonView, VerdictView, type CardContext } from "./cards";

/*
  The promised output, counted again by the cards: the signed promise's
  promisedOut against what the sold route gave in the comparison's own row,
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

type Walked = { account: Hex; commitment: CommitmentCard; payment: PaymentCard; comparison: ComparisonCard; verdict: VerdictCard };

/** An honest seller's flow, up to the verdict card. */
async function walk(): Promise<Walked> {
  const payer = privateKeyToAccount(generatePrivateKey());
  const c = await runStubTool("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene: "good" });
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
  return { account: payer.address, commitment: { ...(c.card as CommitmentCard), commitmentId }, payment, comparison, verdict };
}

const weth = (raw: bigint) => ({ raw: raw.toString(), formatted: raw.toString(), token: "WETH" });
const sign = (v: VerdictCard, m: Record<string, unknown>): VerdictCard => {
  const typedData = { ...v.typedData, message: { ...v.typedData.message, ...m } };
  return { ...v, typedData, digest: hashTypedData(toViemTypedData(typedData)) };
};

/** The same flow with the seller having signed `bps` more than its route gave (negative: less). The rows do not change. */
function promising(w: Walked, bps: bigint, over: { raw?: bigint } = {}): Walked & { out: bigint; promised: bigint } {
  const out = BigInt(w.comparison.rows.find((r) => r.sold)!.out!.raw);
  const promised = over.raw ?? (out * (10_000n + bps)) / 10_000n;
  const promise = { ...w.commitment.promise, message: { ...w.commitment.promise.message, promisedOut: promised.toString() } };
  const promiseHash = hashTypedData(toViemTypedData(promise));
  const short = diffBps(out, promised);
  const kept = short >= -2;
  const commitment: CommitmentCard = { ...w.commitment, promise, promiseHash, promisedOut: weth(promised) };
  const comparison: ComparisonCard = { ...w.comparison, promise: { promised: weth(promised), measured: weth(out), shortBps: short, kept, noiseBand: kept && short < 0 } };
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
      const commitment = { ...w.commitment, promisedOut: { ...w.commitment.promisedOut, raw } } as unknown as CommitmentCard;
      expect(promiseResult(w.comparison, commitment)).toBeNull();
      expect(checkComparison(w.comparison, commitment).ok).toBe(false);
      expect(checkVerdict(w.verdict, commitment, w.comparison, w.payment).ok).toBe(false);
    }
    const before = { ...w.comparison, promise: undefined } as unknown as ComparisonCard;
    expect(checkComparison(before, w.commitment).problems).toContain("The comparison does not say whether the promise was kept.");
    expect(checkVerdict(w.verdict, w.commitment, before, w.payment).ok).toBe(false);
  });

  it("counts from the promise that was hashed, not from the number drawn on the card", async () => {
    const w = promising(await walk(), 50n);
    // The drawn number is lowered to what the route gave; the hashed promise still says more.
    const drawn: CommitmentCard = { ...w.commitment, promisedOut: weth(w.out) };
    expect(promiseResult(w.comparison, drawn)).toBeNull();
    // The whole document is lowered, but not the hash the verdict names.
    const doc: CommitmentCard = { ...drawn, promise: { ...w.commitment.promise, message: { ...w.commitment.promise.message, promisedOut: w.out.toString() } } };
    expect(promiseResult(w.comparison, doc)).toBeNull();
    for (const commitment of [drawn, doc]) expect(checkVerdict(w.verdict, commitment, w.comparison, w.payment).ok).toBe(false);
  });

  it("offers the refund when the sold route reverted at the block", async () => {
    const w = promising(await walk(), 0n);
    const best = w.comparison.rows[1];
    const rows = w.comparison.rows.map((r) => (r.sold ? { ...r, out: null, diffBps: null, verdict: "reverted" as const } : r));
    // What the tools write for it: nothing received, -10000 against the best.
    const message = { ...w.comparison.tca.message, routeOut: "0", bestOut: best.out!.raw, bestRouteHash: best.routeHash, diffBps: -10_000 };
    const comparison: ComparisonCard = {
      ...w.comparison,
      rows,
      best: { label: best.label, routeHash: best.routeHash, out: best.out! },
      promise: { ...w.comparison.promise, measured: null, shortBps: null, kept: false, noiseBand: false },
      sold: { verdict: "reverted", rawVerdict: "reverted", diffBps: null, sellerDiffBps: null, judgedDiffBps: null, freshAllowance: false, noiseBand: false },
      tca: { ...w.comparison.tca, message },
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
    expect(checkComparison({ ...comparison, tca: { ...comparison.tca, message: { ...message, routeOut: "1" } } }, w.commitment).ok).toBe(false);
  });

  it("draws the promise and what the route gave, and never calls a broken promise Best", async () => {
    const broken = promising(await walk(), 50n);
    const html = renderToStaticMarkup(<ComparisonView card={broken.comparison} ctx={ctx({ commitment: broken.commitment })} />);
    expect(html).toContain("Promise broken");
    expect(html).toContain("50 bps less than promised");
    expect(comparisonPill(broken.comparison, broken.commitment)).toBe("Promise broken");
    // Even when the answer itself says kept.
    expect(comparisonPill({ ...broken.comparison, promise: { ...broken.comparison.promise, kept: true } }, broken.commitment)).toBe("Promise broken");
    const kept = promising(await walk(), 0n);
    expect(renderToStaticMarkup(<ComparisonView card={kept.comparison} ctx={ctx({ commitment: kept.commitment })} />)).toContain("Promise kept");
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
  function ranked(w: Walked, sold: number, seller: number, buyer: number, said: Partial<ComparisonCard["sold"]> = {}): ComparisonCard {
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
    return {
      ...w.comparison,
      rows,
      best: { label: rows[top].label, routeHash: rows[top].routeHash, out: rows[top].out! },
      promise: { promised: weth(out), measured: rows[0].out!, shortBps: 0, kept: true, noiseBand: false },
      sold: { verdict, rawVerdict: "best", diffBps: d, sellerDiffBps, judgedDiffBps: judged, freshAllowance: judged !== d, noiseBand, ...said },
      tca: { ...w.comparison.tca, message: { ...w.comparison.tca.message, routeOut: rows[0].out!.raw, bestOut: bestOut.toString(), bestRouteHash: rows[top].routeHash, diffBps: d } },
    };
  }
  /** The same promise for what the sold row gave, so only the rank is in question. */
  const forRows = (w: Walked, c: ComparisonCard) => promising(w, 0n, { raw: BigInt(c.rows[0].out!.raw) }).commitment;

  it("counts best, within tolerance and worse from the rows, with the noise band and the fresh-quote allowance", async () => {
    const w = await walk();
    for (const [sold, seller, buyer, verdict] of [
      [0, 5, 5, "buy"],
      [0, 5, 0, "buy"],
      [2, 0, 0, "buy"], // within 2 bps noise
      [3, 0, 0, "partial"],
      [10, 0, 0, "partial"],
      [11, 0, 0, "refund"],
      [12, 12, 0, "buy"], // a fresh quote 12 better: 10 allowed, 2 is noise
      [16, 16, 0, "partial"],
      [25, 25, 0, "refund"],
    ] as const) {
      const c = ranked(w, sold, seller, buyer);
      const commitment = forRows(w, c);
      expect(checkComparison(c, commitment), `${sold}/${seller}/${buyer}`).toEqual({ ok: true, problems: [] });
      expect(expectedVerdict(c, commitment), `${sold}/${seller}/${buyer}`).toBe(verdict);
    }
  });

  it("does not take the answer's word for the rank", async () => {
    const w = await walk();
    const honest = ranked(w, 40, 0, 0);
    const commitment = forRows(w, honest);
    expect(expectedVerdict(honest, commitment)).toBe("refund");
    for (const said of [
      { verdict: "best" },
      { verdict: "best", judgedDiffBps: 0 },
      { verdict: "best", judgedDiffBps: 0, sellerDiffBps: 0, noiseBand: true },
      { verdict: "within_tolerance" },
      { verdict: "best", judgedDiffBps: undefined },
    ] as Array<Partial<ComparisonCard["sold"]>>) {
      const lied = ranked(w, 40, 0, 0, said);
      expect(expectedVerdict(lied, commitment)).toBe("refund");
      expect(checkComparison(lied, commitment).problems).toContain("The sold route's rank does not follow from the rows.");
    }
  });

  it("closes a comparison that does not say who measured each row, or names another tolerance", async () => {
    const w = await walk();
    const c = ranked(w, 40, 0, 0);
    const commitment = forRows(w, c);
    const without = (i: number): ComparisonCard => ({ ...c, sold: { ...c.sold, verdict: "best", judgedDiffBps: 0 }, rows: c.rows.map((r, j) => (j === i ? { ...r, source: undefined } : r)) });
    for (const lied of [without(0), without(1), without(2), { ...c, rows: c.rows.map((r) => ({ ...r, source: undefined })) }]) {
      expect(checkComparison(lied, commitment).problems).toContain("The sold route's rank cannot be counted from the rows.");
      expect(expectedVerdict(lied, commitment)).toBe("refund");
    }
    // Two sold rows, or the seller's better route passed off as the buyer's.
    expect(checkComparison({ ...c, rows: c.rows.map((r, i) => (i === 1 ? { ...r, sold: true, source: "sold" as const } : r)) }, commitment).ok).toBe(false);
    const wide = { ...c, toleranceBps: 500, sold: { ...c.sold, verdict: "within_tolerance" as const } };
    expect(checkComparison(wide, commitment).problems).toContain("The comparison uses another tolerance than the promise.");
    expect(expectedVerdict(wide, commitment)).toBe("refund");
  });
});
