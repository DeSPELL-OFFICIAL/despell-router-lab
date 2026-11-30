/*
  The same-block comparison replayed from a recorded Base block
  (test/fixtures/recorded-block.json: block 64143677, 5 USDC -> WETH, recorded
  with scripts/live-check.ts on 2026-11-30). Every vendor answer and every
  eth_simulateV1 answer is the real one; nothing reaches the network.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { askBuyerQuotes, buyerCheck, sealBuyerQuotes, soldJudgement } from "../src/buyer.ts";
import { SIM_TAKER } from "../src/constants.ts";
import { readCommitment } from "../src/commitment.ts";
import { offerCommitment, sellerRound } from "../src/seller.ts";
import { type SellerId } from "../src/sellers.ts";
import { verdictDraft } from "../src/verdict.ts";
import { loadRecording, replayFetch } from "./replay.ts";

const recording = loadRecording();
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const createdMs = recording.commitment.createdAt * 1000;

/** One seller's commitment in the round made from the recording. */
async function recordedSale(sellerId: SellerId) {
  const { replay, market } = deps();
  const asked = await sellerRound({ sellAmount: 5_000_000n, routerAddress: ZERO, ttlSeconds: 600 }, market);
  assert.ok(asked.ok);
  const sealed = await sealBuyerQuotes(await askBuyerQuotes(5_000_000n, market), 5_000_000n, asked.round.blockNumber, market);
  assert.ok(sealed.ok);
  return { replay, market, round: asked.round, quotes: sealed.quotes, commitment: offerCommitment(asked.round.offers.find((o) => o.sellerId === sellerId)!, asked.round) };
}

async function recordedCommitment() {
  // Cedar: the seller with several routes of its own.
  return recordedSale("cedar");
}

/** Not in the recording: only the pick reads it, and these tests name the seller. */
const BLOCK_HASH = `0x${"0".repeat(63)}1` as const;

function deps() {
  const replay = replayFetch(recording);
  const rpc = { url: "https://mainnet.base.org", fetch: replay.fetch };
  return { replay, market: { rpc, vendorOptions: { fetch: replay.fetch }, now: () => createdMs, blockHash: async () => BLOCK_HASH, hidingTail: () => "" } };
}

test("at the recorded block every seller sells the best route of its own source and promises exactly what it gave", async () => {
  const { replay, round } = await recordedSale("birch");
  assert.equal(replay.unmatched.length, 0, replay.unmatched.join("\n"));
  assert.deepEqual(round.offers.map((o) => [o.sellerId, o.sold.vendor, o.sold.name, o.candidates.length]), [
    ["alder", "LI.FI", "LI.FI", 1],
    ["birch", "OpenOcean", "OpenOcean", 1],
    ["cedar", "Uniswap v3", "Uniswap v3 0.05% pool", 3],
  ]);
  for (const o of round.offers) {
    assert.equal(o.promise.promisedOut.toString(), o.sold.out, "the promise is what the route gave, no more and no less");
    assert.equal(o.promise.toleranceBps, 10);
    assert.ok(o.candidates.every((c) => BigInt(c.out) <= BigInt(o.sold.out)), "its own best");
  }
  // OpenOcean's route and output are the recorded ones: the same calldata at the same block.
  const recorded = recording.commitment as unknown as { promise: { promisedOut: string; routeHash: string } };
  assert.equal(round.offers[1]!.promise.promisedOut.toString(), recorded.promise.promisedOut);
  assert.equal(round.offers[1]!.promise.routeHash, recorded.promise.routeHash);
});

test("at the recorded block the market decides: Alder (LI.FI) is a refund, Birch (OpenOcean) and Cedar (Uniswap v3) are buys", async () => {
  // 64143677, 5 USDC: KyberSwap best, Uniswap v3 0.05% pool -2 bps, OpenOcean -12, LI.FI -31. Nobody was asked to
  // sell badly; a 12 bps gap is inside the freshness allowance and the noise band.
  for (const [sellerId, kind, diffBps] of [
    ["alder", "refund", -31],
    ["birch", "buy", -12],
    ["cedar", "buy", -2],
  ] as const) {
    const { replay, market, quotes, commitment } = await recordedSale(sellerId);
    const read = readCommitment(commitment, { routerAddress: ZERO, nowSec: recording.commitment.createdAt });
    assert.ok(read, "the commitment checks out");
    const checked = await buyerCheck(read.commitment, quotes, market);
    assert.equal(replay.unmatched.length, 0, replay.unmatched.join("\n"));
    assert.ok(checked.ok, sellerId);
    const { check } = checked;
    assert.equal(check.rows[0]!.sold, true);
    assert.equal(check.sold.diffBps, diffBps, sellerId);
    assert.equal(check.sold.sellerDiffBps, 0, "each seller sold the best of its own routes");
    assert.deepEqual([check.promise.kept, check.promise.shortBps], [true, 0], "and kept its promise to the unit");
    assert.equal(check.best?.vendor, "KyberSwap");
    assert.equal(check.tca?.routeHash, read.commitment.sold.routeHash);
    assert.equal(check.tca?.diffBps, diffBps);
    assert.equal(check.tca?.bestOut, check.best?.out);
    const draft = verdictDraft(soldJudgement(check), 100_000n);
    assert.equal(draft.kind, kind, `${sellerId}: ${check.sold.verdict} ${check.sold.judgedDiffBps}`);
    assert.equal(draft.sellerAmount + draft.buyerAmount, 100_000n);
  }
});

test("an expired promise is not compared", async () => {
  const { commitment, quotes } = await recordedCommitment();
  const { replay, market } = deps();
  const late = await buyerCheck(commitment, quotes, { ...market, now: () => (Number(commitment.promise.expiresAt) + 1) * 1000 });
  assert.deepEqual(late, { ok: false, error: "commitment_expired" });
  assert.equal(replay.calls(), 0, "nothing was fetched");
});

test("a commitment with changed calldata, a changed promise, or a sold route it did not measure is refused", async () => {
  const context = { routerAddress: ZERO, nowSec: recording.commitment.createdAt };
  const base = structuredClone((await recordedCommitment()).commitment) as Record<string, any>;
  assert.ok(readCommitment(base, context), "the unchanged commitment reads");
  const otherData = structuredClone(base);
  otherData.sold.data = `${otherData.sold.data.slice(0, 10)}ff${otherData.sold.data.slice(12)}`;
  assert.equal(readCommitment(otherData, context), null);
  const better = structuredClone(base);
  better.promise.promisedOut = (BigInt(better.promise.promisedOut) + 1n).toString();
  assert.equal(readCommitment(better, context), null);
  const otherSeller = structuredClone(base);
  assert.equal(readCommitment(otherSeller, { ...context, routerAddress: getAddress(SIM_TAKER) }), null);
  const otherPair = structuredClone(base);
  otherPair.promise.buyToken = getAddress(SIM_TAKER);
  assert.equal(readCommitment(otherPair, context), null);
  const alteredCandidate = structuredClone(base);
  alteredCandidate.candidates[1].data = `${alteredCandidate.candidates[1].data.slice(0, 10)}ff${alteredCandidate.candidates[1].data.slice(12)}`;
  assert.equal(readCommitment(alteredCandidate, context), null);
  const soldNotMeasured = structuredClone(base);
  soldNotMeasured.candidates = soldNotMeasured.candidates.filter((c: { routeHash: string }) => c.routeHash !== base.sold.routeHash);
  assert.equal(readCommitment(soldNotMeasured, context), null);
});
