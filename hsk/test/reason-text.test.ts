/*
  What a verdict card says in words, against the numbers of the same card: the first number is the difference in the
  rows, what the verdict counts of it comes after, and only a route that gave the most is called the best. The words
  are made from the signed comparison every time; they are neither signed nor recorded.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_USDC, BASE_WETH, SIM_TAKER } from "../src/constants.ts";
import { createSimulatedHspClient } from "../src/hsp.ts";
import type { Fetch } from "../src/rpc.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";
import { VERDICT_TYPES } from "../src/verdict.ts";

const SECRET = "s".repeat(40);
const UNIT = 100_000_000_000n;
const POOLS = ["Uniswap v3 0.05% pool", "Uniswap v3 0.3% pool", "Uniswap v3 1% pool"] as const;
const CONTRACTS = {
  "LI.FI": "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  KyberSwap: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
  OpenOcean: "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64",
} as const;
type QuoteVendor = keyof typeof CONTRACTS;
const VENDORS = Object.keys(CONTRACTS) as QuoteVendor[];
const ALDER = 0; // sells LI.FI's route
const CEDAR = 2; // sells the best Uniswap v3 pool; the other pools are its own rows
const BEST = 30_000n;
/** `diff` bps under BEST, exact. */
const under = (diff: number) => (BEST * BigInt(10_000 - diff)) / 10_000n;
const OUTS: Record<string, bigint> = { "LI.FI": BEST, KyberSwap: BEST, OpenOcean: 29_900n, [POOLS[0]]: 29_800n, [POOLS[1]]: 29_700n, [POOLS[2]]: 29_400n };

/** HashKey Chain RPC stand-in: the record escrow is deployed there. */
const chain177: Fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body));
  let result: string | null = null;
  if (body.method === "eth_chainId") result = "0xb1";
  else if (body.method === "eth_getCode") result = "0x6080";
  else if (body.method === "eth_call") result = body.params[0].data === "0x313ce567" ? `0x${"6".padStart(64, "0")}` : `0x${"0".repeat(24)}f1b50ed67a9e2cc94ad3c477779e2d4cbfff9029`;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
};

/** One paid sale. `soldGives` is what the sold route gives when the buyer measures it (null: it reverts). */
async function paidSale(pick: number, outs: Record<string, bigint>, soldGives: (out: bigint) => bigint | null = (out) => out) {
  const leg = { chainId: 8453, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: 5_000_000n, taker: SIM_TAKER };
  const route = (prefix: string, vendor: QuoteVendor): RouteCandidate => ({ ...uniswapDirectRoute(leg, "x", 500), label: `${prefix}_${vendor.toLowerCase().replace(/[^a-z]/gu, "")}`, vendor, name: vendor, to: getAddress(CONTRACTS[vendor]), data: (prefix === "buyer" ? "0xb0b0b0b0" : "0x5e115e11") as Hex, quotedOut: 1n });
  const tools = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: createSimulatedHspClient({ nowSec: () => 1_000 }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: chain177 }, escrow: getAddress("0x00000000000000000000000000000000000177e5") },
    ttlSeconds: 600,
    state: createStateSigner([SECRET], () => 1_000),
    now: () => 1_000_000,
    market: {
      block: async () => 100n,
      blockHash: async () => `0x${pick.toString(16).padStart(64, "0")}`,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_l, prefix, only) => ({ candidates: VENDORS.filter((v) => ((only ?? VENDORS) as readonly string[]).includes(v)).map((v) => route(prefix, v)), failures: [] }),
      measure: async (_l, r) => {
        const out = outs[r.name]! * UNIT;
        const given = r.label === "sold" ? soldGives(out) : out;
        return given === null ? { kind: "reverted", cause: "execution", reason: "execution reverted", gasUsed: null } : { kind: "ok", out: given, sent: 5_000_000n, gasUsed: 1 };
      },
    },
  });
  const bag: StateBag = {};
  let cid = "";
  const call = async (name: string, a: Record<string, unknown> = {}) => {
    const answer = await tools.run(name, { ...a, ...(cid ? { commitmentId: cid } : {}), state: bag });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    const good = answer as unknown as { card: Record<string, any>; commitmentId?: string; state?: StateBag };
    if (good.state) Object.assign(bag, good.state);
    if (!cid) cid = good.commitmentId!;
    return good.card;
  };
  await call("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  const wallet = privateKeyToAccount(generatePrivateKey());
  const payment = await call("hsp_pay");
  const prepared = await call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address });
  const typed = prepared.typedData;
  const signature = await wallet.signTypedData({ domain: typed.domain, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: BigInt(typed.message.amount) } });
  const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
  await call("hsp_finalize", { flowId: payment.flowId, signature, confirmed });
  assert.equal((await call("hsp_submit", { flowId: payment.flowId, confirmed })).ready, true);
  return { call, bag, wallet };
}

const verdictOf = async (...sale: Parameters<typeof paidSale>) => (await paidSale(...sale)).call("verdict");
const soldRow = (card: Record<string, any>) => card.comparison.rows.find((r: any) => r.sold);
const bpsIn = (text: string) => [...text.matchAll(/(\d+) bps/gu)].map((m) => Number(m[1]));

test("every number is the card's own: first the difference in the rows, then what counts of it", async () => {
  // Alder's route is `diff` bps under the buyer's KyberSwap quote.
  for (const [diff, judged, kind] of [
    [0, 0, "buy"],
    [1, 0, "buy"],
    [6, 0, "buy"],
    [10, 0, "buy"],
    [11, 1, "buy"], // the noise band
    [12, 2, "buy"],
    [13, 3, "partial"],
    [19, 9, "partial"],
    [20, 10, "partial"],
    [21, 11, "refund"],
    [25, 15, "refund"],
    [60, 50, "refund"],
  ] as const) {
    const card = await verdictOf(ALDER, { ...OUTS, "LI.FI": under(diff) });
    const { sold, toleranceBps, tca } = card.comparison;
    // Not `-diff`: that is -0 at 0, which is not the 0 of a row.
    assert.deepEqual([card.verdict, soldRow(card).diffBps, sold.diffBps, tca.message.diffBps, sold.judgedDiffBps], [kind, 0 - diff, 0 - diff, 0 - diff, 0 - judged], `${diff} bps`);
    for (const text of [card.why.bestExecution, card.reason]) {
      const numbers = bpsIn(text);
      if (diff === 0) {
        assert.match(text, /gave the best output/u);
        assert.deepEqual(numbers, []);
        continue;
      }
      assert.doesNotMatch(text, /gave the best|counted as best/u, `${diff} bps is not the best: ${text}`);
      assert.equal(numbers[0], diff, text);
      if (kind === "buy") assert.match(text, /inside what is allowed\./u);
      else assert.deepEqual(numbers.slice(0, 3), [diff, judged, toleranceBps], text);
    }
  }
});

test("the sentences: buy, partial and refund of a promise that was kept", async () => {
  const at = async (diff: number) => {
    const card = await verdictOf(ALDER, { ...OUTS, "LI.FI": under(diff) });
    return [card.verdict, card.why.bestExecution, card.reason];
  };
  const ahead = "A quote of the buyer's own, taken with the offers, was ahead: up to 10 bps of that are allowed, as quotes and the block are seconds apart.";
  const best = "The sold route gave the best output found at block 100.";
  assert.deepEqual(await at(0), ["buy", best, best]);
  const allowed = "The sold route was 6 bps short of the best found at block 100, inside what is allowed.";
  assert.deepEqual(await at(6), ["buy", allowed, `${allowed} ${ahead}`]);
  const noise = "The sold route was 12 bps short of the best found at block 100, inside what is allowed.";
  assert.deepEqual(await at(12), ["buy", noise, `${noise} ${ahead} The 2 bps that count are within the 2 bps noise band, so nothing is taken off the fee.`]);
  const partial = "The sold route was 19 bps short of the best found at block 100; 9 bps of that count after the allowance, inside the promised 10 bps.";
  assert.deepEqual(await at(19), ["partial", partial, `${partial} ${ahead} The seller keeps 82% of the fee (10000 - 9 x 200).`]);
  const refund = "The sold route was 25 bps short of the best found at block 100; 15 bps of that count after the allowance, more than the promised 10 bps.";
  assert.deepEqual(await at(25), ["refund", refund, `${refund} ${ahead} Full refund.`]);
});

test("when all of the shortfall counts it is said once", async () => {
  // Cedar's other pool gives as much as the one it sold did; on the buyer's run the sold one gives 2 bps less (kept).
  const twoPools = { ...OUTS, "LI.FI": 29_900n, KyberSwap: 29_900n, [POOLS[0]]: BEST, [POOLS[1]]: BEST };
  const card = await verdictOf(CEDAR, twoPools, (out) => out - (out * 2n) / 10_000n);
  assert.deepEqual([card.verdict, card.promiseKept, card.comparison.sold.diffBps, card.comparison.sold.judgedDiffBps], ["buy", true, -2, -2]);
  assert.equal(card.why.bestExecution, "The sold route was 2 bps short of the best found at block 100, inside what is allowed.");
  assert.equal(card.reason, `${card.why.bestExecution} The 2 bps that count are within the 2 bps noise band, so nothing is taken off the fee.`);

  // The seller's other pool gives more on the buyer's run than when the seller chose: nothing of that is allowed.
  for (const [other, words, kind, outcome] of [
    [30_024n, "8 bps short of the best found at block 100, inside the promised 10 bps.", "partial", "The seller keeps 84% of the fee (10000 - 8 x 200)."],
    [30_060n, "20 bps short of the best found at block 100, more than the promised 10 bps.", "refund", "Full refund."],
  ] as const) {
    const outs: Record<string, bigint> = { ...twoPools };
    const { call } = await paidSale(CEDAR, outs);
    outs[POOLS[1]] = other;
    const own = await call("verdict");
    assert.deepEqual([own.verdict, own.promiseKept, own.comparison.sold.judgedDiffBps], [kind, true, own.comparison.sold.diffBps]);
    assert.equal(own.why.bestExecution, `The sold route was ${words}`);
    assert.equal(own.reason, `${own.why.bestExecution} ${outcome}`);
  }
});

test("a broken promise: what was promised, what the sold row gave and by how much less; the rank is only said, not weighed", async () => {
  const twoPools = { ...OUTS, "LI.FI": 29_900n, KyberSwap: 29_900n, [POOLS[0]]: BEST, [POOLS[1]]: BEST };
  const short = (bps: bigint) => (out: bigint) => out - (out * bps) / 10_000n;
  const cases: Array<[Parameters<typeof paidSale>, number, number, number, string]> = [
    // The buyer's own quote is ahead: all of it inside the allowance, the promised tolerance, and beyond both.
    [[ALDER, OUTS, short(10n)], 10, 10, 0, "The sold route was 10 bps short of the best found at block 100."],
    [[ALDER, OUTS, short(19n)], 19, 19, 9, "The sold route was 19 bps short of the best found at block 100."],
    [[ALDER, OUTS, short(25n)], 25, 25, 15, "The sold route was 25 bps short of the best found at block 100."],
    // A route of the seller's own is ahead, inside the promised tolerance and beyond it.
    [[CEDAR, twoPools, short(8n)], 8, 8, 8, "The sold route was 8 bps short of the best found at block 100."],
    [[CEDAR, twoPools, short(25n)], 25, 25, 25, "The sold route was 25 bps short of the best found at block 100."],
    // The buyer's quote is 25 bps ahead and the seller's own route 18.
    [[CEDAR, { ...twoPools, KyberSwap: 30_021n }, short(18n)], 18, 25, 18, "The sold route was 25 bps short of the best found at block 100."],
    // Less than promised, and still the most there is.
    [[CEDAR, { ...OUTS, "LI.FI": 29_900n, KyberSwap: 29_900n, [POOLS[0]]: BEST }, short(10n)], 10, 0, 0, "The sold route gave the best output found at block 100."],
  ];
  for (const [sale, shortBps, diff, judged, rank] of cases) {
    const card = await verdictOf(...sale);
    const { promise, sold } = card.comparison;
    assert.deepEqual([promise.shortBps, soldRow(card).diffBps, sold.judgedDiffBps], [0 - shortBps, 0 - diff, 0 - judged], rank);
    assert.equal(card.why.bestExecution, rank);
    assert.doesNotMatch(`${card.why.bestExecution} ${card.reason}`, /inside|allow|of that count|more than the promised/u, "a refund is not said to be within anything");
    assert.deepEqual([card.verdict, card.promiseKept], ["refund", false]);
    assert.equal(card.why.promise, `The seller promised at least ${promise.promised.formatted} WETH at block 100; the sold route gave ${soldRow(card).out.formatted} WETH, ${shortBps} bps less: the promise was broken.`);
    assert.equal(card.reason, `${card.why.promise} Full refund.`);
  }
});

test("a sold route that reverted, or gave nothing, is said to have done that", async () => {
  const reverted = await verdictOf(ALDER, OUTS, () => null);
  assert.deepEqual([reverted.verdict, soldRow(reverted).diffBps], ["refund", null]);
  assert.equal(reverted.why.bestExecution, "The sold route reverted at block 100.");
  assert.match(reverted.why.promise, /the sold route reverted there: the promise was broken\.$/u);
  assert.deepEqual(bpsIn(reverted.reason), []);

  const nothing = await verdictOf(ALDER, OUTS, () => 0n);
  assert.deepEqual([nothing.verdict, soldRow(nothing).diffBps, nothing.comparison.sold.judgedDiffBps], ["refund", -10_000, null]);
  assert.equal(nothing.why.bestExecution, "The sold route was 10000 bps short of the best found at block 100.");
  assert.match(nothing.why.promise, /the sold route gave 0 WETH, 10000 bps less: the promise was broken\.$/u);
});

test("the words are not signed and not recorded, and the same comparison says the same again", async () => {
  // Nothing the buyer signs is text.
  for (const fields of Object.values(VERDICT_TYPES)) for (const field of fields) assert.doesNotMatch(field.type, /string|^bytes$/u, field.name);

  const { call, bag, wallet } = await paidSale(ALDER, { ...OUTS, "LI.FI": under(19) });
  await call("verify_best_execution");
  const first = await call("verdict");
  const again = await call("verdict");
  assert.deepEqual([again.digest, again.reason, again.why], [first.digest, first.reason, first.why]);
  // Made again from the comparison alone, as after a deploy that words it differently: the digest is the same.
  delete bag.v;
  const remade = await call("verdict");
  assert.deepEqual([remade.digest, remade.reason], [first.digest, first.reason]);

  const phrases = ["The sold route", "short of the best", "The seller promised"];
  const signer = createStateSigner([SECRET], () => 1_000);
  for (const slot of ["k", "v"] as const) {
    const read = signer.read<unknown>(slot, bag[slot]);
    assert.ok(read.ok, slot);
    for (const phrase of phrases) assert.equal(JSON.stringify(read.value).includes(phrase), false, `${slot}: ${phrase}`);
  }
  const typed = first.typedData;
  const verdictSig = await wallet.signTypedData({ domain: typed.domain, types: { Verdict: typed.types.Verdict, TcaRecord: typed.types.TcaRecord }, primaryType: "Verdict", message: typed.message });
  const settled = await call("settle_and_record", { verdictSig });
  assert.equal(settled.record.status, "ready");
  for (const phrase of phrases) assert.equal(settled.record.tx.data.includes(Buffer.from(phrase).toString("hex")), false, phrase);
});
