/*
  The same-block comparison replayed from a recorded Base block
  (test/fixtures/recorded-block.json: block 64143677, 5 USDC -> WETH, recorded
  with scripts/live-check.ts on 2026-11-30). Every vendor answer and every
  eth_simulateV1 answer is the real one; nothing reaches the network.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { buyerCheck, soldJudgement } from "../src/buyer.ts";
import { SIM_TAKER } from "../src/constants.ts";
import { readCommitment } from "../src/commitment.ts";
import { sellerCommit } from "../src/seller.ts";
import { verdictDraft } from "../src/verdict.ts";
import { loadRecording, replayFetch } from "./replay.ts";

const recording = loadRecording();
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const createdMs = recording.commitment.createdAt * 1000;

/** The recorded partial commitment, made again from the recording (same promise; it now also carries the seller's routes). */
async function recordedCommitment() {
  const { market } = deps();
  const sold = await sellerCommit({ sellAmount: 5_000_000n, scene: "partial", routerAddress: ZERO, ttlSeconds: 600 }, market);
  assert.ok(sold.ok);
  return sold.commitment;
}

function deps() {
  const replay = replayFetch(recording);
  const rpc = { url: "https://mainnet.base.org", fetch: replay.fetch };
  return { replay, market: { rpc, vendorOptions: { fetch: replay.fetch }, now: () => createdMs } };
}

test("the recorded partial scene replays to the same promise", async () => {
  const { replay, market } = deps();
  const sold = await sellerCommit({ sellAmount: 5_000_000n, scene: "partial", routerAddress: ZERO, ttlSeconds: 600 }, market);
  assert.equal(replay.unmatched.length, 0, replay.unmatched.join("\n"));
  assert.ok(sold.ok);
  const recorded = recording.commitment as unknown as { promise: Record<string, unknown>; promiseHash: string; sold: { name: string } };
  assert.deepEqual(sold.commitment.promise, recorded.promise);
  assert.equal(sold.commitment.promiseHash, recorded.promiseHash);
  assert.equal(sold.commitment.sold.name, recorded.sold.name);
  // Six seller routes were measured: three vendors and three Uniswap v3 pools.
  assert.equal(sold.commitment.sellerRanking.length, 6);
});

test("the buyer finds the partial sale within tolerance and splits the fee", async () => {
  const { replay, market } = deps();
  // The seller's exchanges come first in the recording; replay them, then check the recorded commitment.
  const sold = await sellerCommit({ sellAmount: 5_000_000n, scene: "partial", routerAddress: ZERO, ttlSeconds: 600 }, market);
  assert.ok(sold.ok);
  const read = readCommitment(sold.commitment, { routerAddress: ZERO, nowSec: recording.commitment.createdAt });
  assert.ok(read, "the commitment checks out");
  assert.equal(read.commitment.promiseHash, (recording.commitment as unknown as { promiseHash: string }).promiseHash, "the same promise as recorded");
  assert.equal(read.commitment.candidates.length, 6, "all six seller routes are committed");
  const result = await buyerCheck(read.commitment, market);
  assert.equal(replay.unmatched.length, 0, replay.unmatched.join("\n"));
  assert.ok(result.ok);
  const check = result.check;
  assert.equal(check.blockNumber, "64143677");
  assert.ok(check.rows.length >= 3, "at least three routes measured");
  assert.equal(check.rows[0]!.sold, true);
  assert.equal(check.sold.rawVerdict, "within_tolerance");
  // The seller's own KyberSwap route, run again at the same block, is the best: 12 bps over the sold OpenOcean route.
  assert.equal(check.sold.sellerDiffBps, -12);
  assert.equal(check.sold.diffBps, -12);
  assert.equal(check.sold.judgedDiffBps, -12);
  assert.equal(check.sold.freshAllowance, false);
  assert.equal(check.sold.noiseBand, false);
  assert.equal(check.best?.vendor, "KyberSwap");
  assert.deepEqual(new Set(check.rows.map((r) => r.source)), new Set(["sold", "seller", "buyer"]));
  // A committed route run again gives exactly what the seller measured.
  for (const row of check.rows.filter((r) => r.source === "seller")) {
    assert.equal(row.out, read.commitment.candidates.find((c) => c.label === row.label)?.out, row.label);
  }
  // TCA: the sold route against the best, as measured.
  assert.equal(check.tca?.routeHash, read.commitment.sold.routeHash);
  assert.equal(check.tca?.diffBps, -12);
  assert.equal(check.tca?.bestOut, check.best?.out);
  const draft = verdictDraft(soldJudgement(check), 100_000n);
  assert.equal(draft.kind, "partial");
  assert.equal(draft.sellerShareBps, 10_000 - 12 * 200);
  assert.equal(draft.sellerAmount + draft.buyerAmount, 100_000n);
});

test("the same block sold honestly is a buy, and the worst route sold as best is a refund", async () => {
  for (const [scene, expected] of [
    ["good", "buy"],
    ["bad", "refund"],
  ] as const) {
    const { replay, market } = deps();
    const sold = await sellerCommit({ sellAmount: 5_000_000n, scene, routerAddress: ZERO, ttlSeconds: 600 }, market);
    assert.ok(sold.ok, scene);
    const checked = await buyerCheck(sold.commitment, market);
    assert.equal(replay.unmatched.length, 0, replay.unmatched.join("\n"));
    assert.ok(checked.ok, scene);
    const draft = verdictDraft(soldJudgement(checked.check), 100_000n);
    assert.equal(draft.kind, expected, `${scene}: sold ${sold.commitment.sold.name}, ${checked.check.sold.rawVerdict} ${checked.check.sold.diffBps}`);
    if (scene === "bad") assert.equal(sold.commitment.sold.name, "Uniswap v3 1% pool");
  }
});

test("an expired promise is not compared", async () => {
  const commitment = await recordedCommitment();
  const { replay, market } = deps();
  const late = await buyerCheck(commitment, { ...market, now: () => (Number(commitment.promise.expiresAt) + 1) * 1000 });
  assert.deepEqual(late, { ok: false, error: "commitment_expired" });
  assert.equal(replay.calls(), 0, "nothing was fetched");
});

test("a commitment with changed calldata, a changed promise, or a sold route it did not measure is refused", async () => {
  const context = { routerAddress: ZERO, nowSec: recording.commitment.createdAt };
  const base = structuredClone(await recordedCommitment()) as Record<string, any>;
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
