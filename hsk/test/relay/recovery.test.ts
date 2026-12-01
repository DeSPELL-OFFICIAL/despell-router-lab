/*
  An uncertain submit (HSP may or may not have taken it) opens again only once the signed EIP-3009 authorization can
  no longer land: HSP still says payment-required, the settlement chain and the relay's clock are both past the
  signed validBefore plus a minute, and the token says that authorization was never used. Anything short of that, or
  anything that cannot be read, keeps it closed.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { relayPromiseInput } from "../../src/hsp.ts";
import { HSP_QA_PREPARE } from "../../relay/fake-hsp.ts";
import { call, promiseFor, signPayment, startHarness, type Harness } from "./harness.ts";

const PAST_VALID_BEFORE_MS = 5 * 60_000 + 62_000; // the fake's quote is 5 minutes; the margin is 60 seconds

async function toFinalized(h: Harness): Promise<{ flowId: string; payer: PrivateKeyAccount; confirmed: Record<string, string>; nonce: string }> {
  const payer = privateKeyToAccount(generatePrivateKey());
  h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
  const order = await call(h.url, "POST", "/v1/orders", { priceUsd: "0.10", promise: relayPromiseInput(promiseFor(h.router.address)) });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const flowId = order.body.flow.flow_id as string;
  const { confirmed, nonce } = await finalize(h, flowId, payer);
  return { flowId, payer, confirmed, nonce };
}

async function finalize(h: Harness, flowId: string, payer: PrivateKeyAccount) {
  const prepared = await call(h.url, "POST", `/v1/orders/${flowId}/prepare`, { payer: payer.address });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const done = await call(h.url, "POST", `/v1/orders/${flowId}/finalize`, { signature: await signPayment(payer, prepared.body.eip712), confirmed: prepared.body.confirm });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return { confirmed: prepared.body.confirm as Record<string, string>, nonce: prepared.body.eip712.message.nonce as string };
}

/** A submit HSP answered 500 to without running it: uncertain for the relay, and in truth never received. */
async function lostSubmit(h: Harness) {
  const f = await toFinalized(h);
  h.fake.fault("submit_payment", { kind: "http-before", status: 500 });
  const answer = await call(h.url, "POST", `/v1/orders/${f.flowId}/submit`, { confirmed: f.confirmed });
  assert.deepEqual([answer.status, answer.body.flow.stage], [202, "submit-uncertain"]);
  return f;
}

async function poll(h: Harness, rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    h.advance(16_000);
    await h.service.pollDue();
  }
}

test("a lost submit opens again after the authorization lapsed, and the new payment registers once", async () => {
  const h = await startHarness();
  try {
    const f = await lostSubmit(h);
    await poll(h, 2);
    assert.equal(h.store.get(f.flowId)?.stage, "submit-uncertain");
    assert.equal((await call(h.url, "POST", `/v1/orders/${f.flowId}/prepare`, { payer: f.payer.address })).body.error, "already_submitted", "still valid: it could land");
    h.advance(PAST_VALID_BEFORE_MS);
    await h.service.pollDue();
    assert.equal(h.store.get(f.flowId)?.stage, "quote-expired");
    assert.equal(h.store.get(f.flowId)?.finalized, null, "the old signature is gone");
    const again = await finalize(h, f.flowId, f.payer);
    assert.notEqual(again.nonce, f.nonce, "a new authorization");
    assert.equal((await call(h.url, "POST", `/v1/orders/${f.flowId}/submit`, { confirmed: again.confirmed })).status, 202);
    await poll(h);
    assert.equal(h.store.get(f.flowId)?.register?.state, "confirmed");
    assert.equal(h.chain.sent.length, 1);
    assert.equal(h.chain.payments.size, 1, "paid once");
  } finally {
    await h.close();
  }
});

test("prepare itself looks again, so the person does not wait for the timer; a submit cut off by a restart too", async () => {
  const h = await startHarness();
  try {
    const f = await lostSubmit(h);
    h.advance(PAST_VALID_BEFORE_MS);
    const prepared = await call(h.url, "POST", `/v1/orders/${f.flowId}/prepare`, { payer: f.payer.address });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));

    // The process died between writing `submitting` and hearing from HSP.
    const g = await toFinalized(h);
    h.store.put({ ...h.store.get(g.flowId)!, stage: "submitting", submittedAt: Date.now() });
    assert.equal((await call(h.url, "POST", `/v1/orders/${g.flowId}/prepare`, { payer: g.payer.address })).body.error, "already_submitted");
    h.advance(PAST_VALID_BEFORE_MS);
    await h.service.pollDue();
    assert.equal(h.store.get(g.flowId)?.stage, "quote-expired");
  } finally {
    await h.close();
  }
});

for (const [name, arrange] of [
  ["the settlement chain's latest block is not past validBefore plus a minute", (h: Harness) => void (h.chain.lagMs = 60_000)],
  ["the authorization was used on chain although HSP still says payment-required", (h: Harness, f: { payer: PrivateKeyAccount; nonce: string }) => void h.chain.usedAuthorizations.add(`${f.payer.address}:${f.nonce}`.toLowerCase())],
  ["the chain cannot be read", (h: Harness) => void (h.chain.authorization = async () => Promise.reject(new Error("rpc down")))],
  ["the settlement RPC is on another chain now", (h: Harness) => void (h.chain.chainId = async () => 1)],
  ["the escrow's registrar is another key now", (h: Harness) => void (h.chain.escrowRegistrar = async () => getAddress("0x00000000000000000000000000000000000000aa"))],
  ["HSP cannot be asked", (h: Harness) => void h.fake.fault("query_payment", { kind: "http-before", status: 500 })],
] as const) {
  test(`stays closed when ${name}`, async () => {
    const h = await startHarness();
    try {
      const f = await lostSubmit(h);
      h.advance(PAST_VALID_BEFORE_MS);
      arrange(h, f);
      const prepared = await call(h.url, "POST", `/v1/orders/${f.flowId}/prepare`, { payer: f.payer.address });
      assert.deepEqual([prepared.status, prepared.body.error], [409, "already_submitted"], JSON.stringify(prepared.body));
      assert.equal(h.store.get(f.flowId)?.stage, "submit-uncertain");
    } finally {
      await h.close();
    }
  });
}

test("stays closed before the relay's own clock is past it, and once HSP has taken the submit", async () => {
  const h = await startHarness();
  try {
    const f = await lostSubmit(h);
    h.chain.lagMs = -PAST_VALID_BEFORE_MS * 2; // the chain says it is long past
    h.advance(5 * 60_000 + 30_000); // validBefore passed, the minute's margin has not
    assert.equal((await call(h.url, "POST", `/v1/orders/${f.flowId}/prepare`, { payer: f.payer.address })).body.error, "already_submitted");
    h.chain.lagMs = 0;

    // HSP ran the submit and then answered 500; its status is no longer payment-required.
    const taken = await toFinalized(h);
    h.fake.fault("submit_payment", { kind: "http-after", status: 500 });
    assert.equal((await call(h.url, "POST", `/v1/orders/${taken.flowId}/submit`, { confirmed: taken.confirmed })).body.flow.stage, "submit-uncertain");
    h.advance(PAST_VALID_BEFORE_MS);
    assert.equal((await call(h.url, "POST", `/v1/orders/${taken.flowId}/prepare`, { payer: taken.payer.address })).body.error, "already_submitted");
    assert.equal(h.store.get(taken.flowId)?.stage, "submitted");
    await poll(h);
    assert.equal(h.chain.sent.length, 1);
  } finally {
    await h.close();
  }
});

test("the timer keeps it closed while the settlement chain is past validBefore but the relay's own clock is not", async () => {
  const h = await startHarness();
  try {
    const f = await lostSubmit(h);
    h.chain.lagMs = -2 * PAST_VALID_BEFORE_MS; // the chain's blocks are far ahead
    h.advance(5 * 60_000 + 10_000); // validBefore passed by 10 seconds on our clock, the minute's margin has not
    await h.service.pollDue();
    assert.equal(h.store.get(f.flowId)?.stage, "submit-uncertain", "queried, but not reopened");
    // Past the margin on both, the same timer opens it.
    h.advance(60_000);
    h.chain.lagMs = 0;
    h.advance(1_000);
    await h.service.pollDue();
    assert.equal(h.store.get(f.flowId)?.stage, "quote-expired");
  } finally {
    await h.close();
  }
});

test("stays closed when HSP says the payment is under way, although the chain shows no use of the authorization", async () => {
  const h = await startHarness();
  try {
    const underWay = await toFinalized(h);
    h.fake.fault("submit_payment", { kind: "http-after", status: 500 });
    await call(h.url, "POST", `/v1/orders/${underWay.flowId}/submit`, { confirmed: underWay.confirmed });
    h.chain.usedAuthorizations.clear();
    h.advance(PAST_VALID_BEFORE_MS);
    assert.equal((await call(h.url, "POST", `/v1/orders/${underWay.flowId}/prepare`, { payer: underWay.payer.address })).body.error, "already_submitted");
    assert.equal(h.store.get(underWay.flowId)?.stage, "submitted");
  } finally {
    await h.close();
  }
});

test("with HSP QA's hour-long authorization a lost submit stays closed for that hour, also once its quote is over", async () => {
  const h = await startHarness({ fake: HSP_QA_PREPARE });
  try {
    const f = await lostSubmit(h);
    const prepareAgain = async () => (await call(h.url, "POST", `/v1/orders/${f.flowId}/prepare`, { payer: f.payer.address })).body;
    h.advance(PAST_VALID_BEFORE_MS); // the quote's 5 minutes and the margin: the signature still lives
    await h.service.pollDue();
    assert.equal(h.store.get(f.flowId)?.stage, "submit-uncertain");
    assert.equal((await prepareAgain()).error, "already_submitted");
    h.advance(3_599_000 - 5 * 60_000 - 5_000); // validBefore is past, the minute's margin is not
    await h.service.pollDue();
    assert.equal(h.store.get(f.flowId)?.stage, "submit-uncertain");
    assert.equal((await prepareAgain()).error, "already_submitted");
    h.advance(70_000);
    const again = await prepareAgain();
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.notEqual(again.eip712.message.nonce, f.nonce, "a new authorization");
    assert.equal(h.chain.payments.size, 0, "nothing was paid");
  } finally {
    await h.close();
  }
});
