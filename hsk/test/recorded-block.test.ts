/*
  The same-block comparison replayed from a recorded Base block
  (test/fixtures/recorded-block.json: block 64143677, 5 USDC -> WETH, recorded
  with scripts/live-check.ts on 2026-11-30). Every vendor answer and every
  eth_simulateV1 answer is the real one; nothing reaches the network.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { buyerCheck } from "../src/buyer.ts";
import { SIM_TAKER } from "../src/constants.ts";
import { readCommitment } from "../src/commitment.ts";
import { sellerCommit } from "../src/seller.ts";
import { verdictDraft } from "../src/verdict.ts";
import { loadRecording, replayFetch } from "./replay.ts";

const recording = loadRecording();
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const createdMs = recording.commitment.createdAt * 1000;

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
  assert.ok((await sellerCommit({ sellAmount: 5_000_000n, scene: "partial", routerAddress: ZERO, ttlSeconds: 600 }, market)).ok);
  const read = readCommitment(recording.commitment, { routerAddress: ZERO, nowSec: recording.commitment.createdAt });
  assert.ok(read, "the recorded commitment checks out");
  const result = await buyerCheck(read.commitment, market);
  assert.equal(replay.unmatched.length, 0, replay.unmatched.join("\n"));
  assert.ok(result.ok);
  const check = result.check;
  assert.equal(check.blockNumber, "64143677");
  assert.ok(check.rows.length >= 3, "at least three routes measured");
  assert.equal(check.rows[0]!.sold, true);
  assert.equal(check.sold.rawVerdict, "within_tolerance");
  assert.equal(check.sold.diffBps, -11);
  assert.equal(check.sold.noiseBand, false);
  assert.equal(check.best?.vendor, "KyberSwap");
  // TCA: the sold route against the best, as measured.
  assert.equal(check.tca?.routeHash, read.commitment.sold.routeHash);
  assert.equal(check.tca?.diffBps, -11);
  assert.equal(check.tca?.bestOut, check.best?.out);
  const draft = verdictDraft(check.sold, 100_000n);
  assert.equal(draft.kind, "partial");
  assert.equal(draft.sellerShareBps, 10_000 - 11 * 200);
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
    const draft = verdictDraft(checked.check.sold, 100_000n);
    assert.equal(draft.kind, expected, `${scene}: sold ${sold.commitment.sold.name}, ${checked.check.sold.rawVerdict} ${checked.check.sold.diffBps}`);
    if (scene === "bad") assert.equal(sold.commitment.sold.name, "Uniswap v3 1% pool");
  }
});

test("an expired promise is not compared", async () => {
  const { replay, market } = deps();
  const read = readCommitment(recording.commitment, { routerAddress: ZERO, nowSec: recording.commitment.createdAt })!;
  const late = await buyerCheck(read.commitment, { ...market, now: () => (Number(read.commitment.promise.expiresAt) + 1) * 1000 });
  assert.deepEqual(late, { ok: false, error: "commitment_expired" });
  assert.equal(replay.calls(), 0, "nothing was fetched");
});

test("a commitment with changed calldata or a changed promise is refused", () => {
  const context = { routerAddress: ZERO, nowSec: recording.commitment.createdAt };
  const base = structuredClone(recording.commitment) as Record<string, any>;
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
});
