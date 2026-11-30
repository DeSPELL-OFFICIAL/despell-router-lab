/*
  The promise says two things: at block N the route gives at least `promisedOut`, and no route anyone could have used
  gives more than `toleranceBps` better. The buyer checks both, separately. Breaking the first is a refund whatever
  the second says.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { askBuyerQuotes, buyerCheck, sealBuyerQuotes, soldJudgement, swapRouteFor } from "../src/buyer.ts";
import type { Commitment } from "../src/commitment.ts";
import { createSimulatedHspClient } from "../src/hsp.ts";
import { promiseFromJson, promiseHash } from "../src/promise.ts";
import { offerCommitment, sellerRound } from "../src/seller.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";
import { verdictDraft } from "../src/verdict.ts";
import { loadRecording, replayFetch } from "./replay.ts";

const recording = loadRecording();
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
/** Picks Cedar (2 of 3), the seller whose route is the market's best here. */
const BLOCK_HASH = `0x${"0".repeat(63)}2` as const;

/** An honest sale on the recorded block, with the promised output changed by `change`. */
async function honestSale(change: (promisedOut: bigint) => bigint) {
  const replay = replayFetch(recording);
  const market = { rpc: { url: "https://mainnet.base.org", fetch: replay.fetch }, vendorOptions: { fetch: replay.fetch }, now: () => recording.commitment.createdAt * 1000, blockHash: async () => BLOCK_HASH, hidingTail: () => "" };
  const asked = await sellerRound({ sellAmount: 5_000_000n, routerAddress: ZERO, ttlSeconds: 600 }, market);
  assert.ok(asked.ok);
  const cedar = offerCommitment(asked.round.offers.find((o) => o.sellerId === "cedar")!, asked.round);
  const measured = BigInt(cedar.promise.promisedOut);
  const promise = promiseFromJson({ ...cedar.promise, promisedOut: change(measured).toString() })!;
  const commitment: Commitment = { ...cedar, promise: { ...cedar.promise, promisedOut: promise.promisedOut.toString() }, promiseHash: promiseHash(promise) };
  const sealed = await sealBuyerQuotes(await askBuyerQuotes(5_000_000n, market), 5_000_000n, asked.round.blockNumber, market);
  assert.ok(sealed.ok);
  const result = await buyerCheck(commitment, sealed.quotes, market);
  assert.ok(result.ok);
  return { measured, check: result.check, draft: verdictDraft(soldJudgement(result.check), 100_000n) };
}

test("a promise of more than the sold route gives at block N is broken: refund, although the route is the best there is", async () => {
  for (const change of [(out: bigint) => out * 2n, (out: bigint) => out + out / 100n, (out: bigint) => out + (out * 4n) / 10_000n]) {
    const { measured, check, draft } = await honestSale(change);
    assert.equal(check.promise.kept, false);
    assert.ok(check.promise.shortBps! < -2, `${check.promise.shortBps}`);
    assert.equal(check.promise.measuredOut, measured.toString());
    assert.equal(check.sold.verdict, "best", "the best-execution answer stays its own");
    assert.equal(draft.kind, "refund");
    assert.equal(draft.sellerAmount, 0n);
    // The swap then uses the best other route, not the one sold on a broken promise.
    assert.equal(swapRouteFor(check, draft.kind)?.which, "best_found");
  }
});

test("an exact or modest promise is kept, and up to 2 bps short counts as kept (the noise band)", async () => {
  const exact = await honestSale((out) => out);
  assert.deepEqual([exact.check.promise.kept, exact.check.promise.shortBps, exact.check.promise.noiseBand, exact.draft.kind], [true, 0, false, "buy"]);
  const modest = await honestSale((out) => out - out / 100n);
  assert.deepEqual([modest.check.promise.kept, modest.check.promise.shortBps, modest.draft.kind], [true, 0, "buy"]);
  const noise = await honestSale((out) => out + out / 10_000n);
  assert.equal(noise.check.promise.kept, true);
  assert.ok(noise.check.promise.shortBps === -1 || noise.check.promise.shortBps === -2, `${noise.check.promise.shortBps}`);
  assert.deepEqual([noise.check.promise.noiseBand, noise.draft.kind], [true, "buy"]);
});

// ---------------------------------------------------------------- through the tools

const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
const SECRET = "s".repeat(40);

/** An offline market whose sold route gives `checkedOut(out)` when the buyer measures it (null: it reverts). */
function shop(checkedOut: (out: bigint) => bigint | null) {
  const leg = { chainId: 8453, sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), buyToken: getAddress("0x4200000000000000000000000000000000000006"), sellAmount: 5_000_000n, taker: KYBER };
  const outs: Record<string, bigint> = { "LI.FI": 2990n, KyberSwap: 2999n, OpenOcean: 2985n, "Uniswap v3 0.05% pool": 3000n, "Uniswap v3 0.3% pool": 2970n, "Uniswap v3 1% pool": 2940n };
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string, salt: number): RouteCandidate => ({
    ...uniswapDirectRoute(leg, label, 500),
    data: `0x${salt.toString(16).padStart(8, "0")}` as Hex,
    label,
    vendor,
    name: vendor,
    to: getAddress(to),
    quotedOut: 1n,
  });
  const signer = createStateSigner([SECRET], () => 1_000);
  const tools = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: createSimulatedHspClient({ nowSec: () => 1_000 }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 600,
    state: signer,
    now: () => 1_000_000,
    market: {
      block: async () => 100n,
      blockHash: async () => BLOCK_HASH,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_leg, prefix) => ({
        candidates: [
          route(`${prefix}_lifi`, "LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", prefix === "seller" ? 1 : 11),
          route(`${prefix}_kyber`, "KyberSwap", KYBER, prefix === "seller" ? 2 : 12),
          route(`${prefix}_oo`, "OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64", prefix === "seller" ? 3 : 13),
        ],
        failures: [],
      }),
      measure: async (_leg, r) => {
        const out = outs[r.name]! * 1_000_000_000_000n;
        const given = r.label === "sold" ? checkedOut(out) : out;
        return given === null ? { kind: "reverted", cause: "execution", reason: "execution reverted", gasUsed: null } : { kind: "ok", out: given, sent: 5_000_000n, gasUsed: 100_000 };
      },
    },
  });
  return { tools, signer };
}

async function buyFrom(tools: ReturnType<typeof createHskTools>) {
  const bag: StateBag = {};
  let cid = "";
  const call = async (name: string, a: Record<string, unknown> = {}) => {
    const answer = await tools.run(name, { ...a, ...(cid ? { commitmentId: cid } : {}), state: bag });
    if (answer.ok && answer.state) Object.assign(bag, answer.state as StateBag);
    if (answer.ok && !cid) cid = answer.commitmentId as string;
    return answer as { ok: boolean; error?: string; card?: Record<string, any> };
  };
  await call("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  const wallet = privateKeyToAccount(generatePrivateKey());
  const payment = (await call("hsp_pay")).card!;
  const prepared = (await call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address })).card!;
  const typed = prepared.typedData;
  const signature = await wallet.signTypedData({ domain: typed.domain, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: BigInt(typed.message.amount) } });
  const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
  await call("hsp_finalize", { flowId: payment.flowId, signature, confirmed });
  assert.equal((await call("hsp_submit", { flowId: payment.flowId, confirmed })).card!.ready, true);
  return { call, bag, cid: () => cid };
}

test("the comparison and the verdict answer 'was the promise kept' and 'was it the best' separately", async () => {
  const short = await buyFrom(shop((out) => out - out / 1_000n).tools); // 10 bps less than promised
  const compared = (await short.call("verify_best_execution")).card!;
  assert.deepEqual([compared.promise.kept, compared.promise.shortBps, compared.promise.promised.raw, compared.promise.measured.raw], [false, -10, "3000000000000000", "2997000000000000"]);
  const verdict = (await short.call("verdict")).card!;
  assert.deepEqual([verdict.verdict, verdict.promiseKept, verdict.sellerShareBps], ["refund", false, 0]);
  assert.match(verdict.why.promise, /promised .* gave .* 10 bps less/u);
  assert.match(verdict.why.bestExecution, /bps|best/u);
  assert.match(verdict.reason, /promise/u);

  const honest = await buyFrom(shop((out) => out).tools);
  const good = (await honest.call("verdict")).card!;
  assert.deepEqual([good.verdict, good.promiseKept], ["buy", true]);
  assert.match(good.why.promise, /kept/u);

  const reverted = await buyFrom(shop(() => null).tools);
  const none = (await reverted.call("verdict")).card!;
  assert.deepEqual([none.verdict, none.promiseKept, none.comparison.promise.measured], ["refund", false, null]);
});

test("a comparison signed before the promise was checked is not used for a verdict", async () => {
  const { tools, signer } = shop((out) => out - out / 1_000n);
  const s = await buyFrom(tools);
  await s.call("verify_best_execution");
  const read = signer.read<Record<string, any>>("k", s.bag.k);
  assert.ok(read.ok);
  // The same server's own older token, from before `promise` existed.
  const { promise: _promise, ...check } = read.value.check;
  s.bag.k = signer.sign("k", { cid: read.value.cid, promiseHash: read.value.promiseHash, check }, 600);
  const answer = await s.call("verdict");
  assert.deepEqual([answer.ok, answer.error], [false, "state_invalid"]);
});
