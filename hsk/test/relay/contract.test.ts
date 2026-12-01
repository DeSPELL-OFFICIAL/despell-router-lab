/*
  The relay contract, end to end: the app's relay client (src/hsp.ts, live mode) against the relay's real HTTP
  handler and service, which call a fake HSP MCP server and an in-memory settlement chain.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createRelayHspClient, orderIdForFlow, paymentReady, type HspClient } from "../../src/hsp.ts";
import { promiseHash, verifyPromiseSignature, promiseFromJson } from "../../src/promise.ts";
import { ROUTE_FEE_USD } from "../../src/constants.ts";
import { HSP_QA_PREPARE } from "../../relay/fake-hsp.ts";
import type { HspMcp } from "../../relay/mcp-client.ts";
import { CHAIN_ID, ESCROW, SECRET, TOKEN, call, promiseFor, signPayment, startHarness, type Harness } from "./harness.ts";

const SEPOLIA = { chainId: CHAIN_ID, token: TOKEN };
/** HSP QA's other network with an eip3009 USDC (get_chain_config, 2026-12-01). */
const HASHKEY_TESTNET = { chainId: 133, token: getAddress("0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6") };

function appClient(h: Harness, secret = SECRET, settlement: { chainId: number; token: Address } = SEPOLIA): HspClient {
  return createRelayHspClient({ url: h.url, secret, escrow: ESCROW, ...settlement, decimals: 6 });
}

/** Polls the relay as its timer would, 16 seconds apart, until `done` or `max` rounds. */
async function pollUntil(h: Harness, done: () => boolean, max = 12): Promise<void> {
  for (let i = 0; i < max && !done(); i += 1) {
    h.advance(16_000);
    await h.service.pollDue();
  }
}

for (const variant of [
  { name: "Sepolia, JSON answers", settlement: SEPOLIA, network: "sepolia", sse: false },
  { name: "HashKey Chain Testnet, SSE answers", settlement: HASHKEY_TESTNET, network: "hashkey-testnet", sse: true },
]) {
  test(`app relay mode to the relay to HSP and back (${variant.name}): order, prepare, sign, finalize, submit, register once`, async () => {
    const h = await startHarness({ fake: { ...variant.settlement, sse: variant.sse }, chain: variant.settlement });
    try {
      const app = appClient(h, SECRET, variant.settlement);
      const payer = privateKeyToAccount(generatePrivateKey());
      h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);

      const router = await app.routerAddress();
      assert.ok(router.ok);
      assert.equal(router.value, h.router.address);

      // The relay signs the promise the app sold, with its router key; the app checks it field for field.
      const promise = promiseFor(router.value);
      const order = await app.createOrder({ promise, priceUsd: ROUTE_FEE_USD });
      assert.ok(order.ok, JSON.stringify(order));
      const flow = order.value.flow;
      assert.equal(flow.promiseHash, promiseHash(promise));
      assert.equal(flow.orderId, orderIdForFlow(flow.flowId));
      assert.deepEqual([flow.chainId, flow.network, flow.token], [variant.settlement.chainId, variant.network, variant.settlement.token]);
      assert.equal(await verifyPromiseSignature(promise, flow.promiseSignature, h.router.address), true);
      // The HSP cart line names the promise digest; the order pays the escrow in the escrow's token.
      const hspOrder = h.fake.orders.get(flow.flowId)!;
      assert.equal(hspOrder.payTo, ESCROW);
      assert.match(JSON.stringify(hspOrder.contents), new RegExp(flow.promiseHash));

      const prepared = await app.prepare(order.value.known, payer.address);
      assert.ok(prepared.ok, JSON.stringify(prepared));
      assert.equal(prepared.value.prepared.amountRaw, "100000");
      assert.equal(prepared.value.prepared.balanceSufficient, true);

      const signature = await signPayment(payer, prepared.value.prepared.typedData);
      const confirmed = { payTo: ESCROW, payer: payer.address, amountRaw: "100000" };
      const finalized = await app.finalize(prepared.value.known, signature, confirmed);
      assert.ok(finalized.ok, JSON.stringify(finalized));

      const submitted = await app.submit(finalized.value.known, confirmed);
      assert.ok(submitted.ok, JSON.stringify(submitted));
      assert.equal(submitted.value.flow.stage, "submitted");
      assert.equal(paymentReady(submitted.value.flow), false, "not ready before query_payment and the register");

      await pollUntil(h, () => h.store.get(flow.flowId)?.register?.state === "confirmed");
      const status = await app.status(submitted.value.known, false);
      assert.ok(status.ok, JSON.stringify(status));
      assert.equal(status.value.flow.payment?.status, "payment-safe");
      assert.equal(status.value.flow.payment?.attributionVerified, true);
      assert.equal(status.value.flow.registered, true);
      assert.deepEqual(status.value.flow.register, { state: "confirmed", txHash: h.store.get(flow.flowId)!.register!.txHash, reason: null });
      assert.equal(paymentReady(status.value.flow), true);

      // One register, with the payment's on-chain amount, the confirmed payer, the router as seller and the promise.
      assert.equal(h.chain.sent.length, 1);
      const sent = h.chain.sent[0]!;
      assert.deepEqual(
        { orderId: sent.orderId, buyer: sent.buyer, seller: sent.seller, amount: sent.amount, promiseHash: sent.promiseHash },
        { orderId: flow.orderId, buyer: payer.address, seller: h.router.address, amount: 100_000n, promiseHash: flow.promiseHash },
      );
      // Later polls and a restart on the same ledger send nothing again.
      for (let i = 0; i < 3; i += 1) {
        h.advance(16_000);
        await h.service.pollDue();
      }
      const again = h.restart();
      await again.pollDue();
      assert.equal(h.chain.sent.length, 1);
      const calls = h.fake.stats().toolCalls;
      assert.deepEqual(
        [calls.create_order, calls.prepare_payment, calls.finalize_payment, calls.submit_payment],
        [1, 1, 1, 1],
        "each HSP step once",
      );
      assert.ok((calls.query_payment ?? 0) >= 5 && (calls.query_payment ?? 0) <= 7, `stops querying at payment-safe (${calls.query_payment})`);

      // The ledger on disk holds the flow and its payment keys, and no secret.
      const ledger = readFileSync(join(h.dataDir, "flows.json"), "utf8");
      assert.match(ledger, new RegExp(flow.flowId));
      assert.equal(ledger.includes(SECRET), false);
    } finally {
      await h.close();
    }
  });
}

test("app relay mode: a submit HSP lost is prepared again by the app once its authorization lapsed, and pays once", async () => {
  const h = await startHarness();
  try {
    const app = appClient(h);
    const payer = privateKeyToAccount(generatePrivateKey());
    h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
    const router = await app.routerAddress();
    assert.ok(router.ok);
    const order = await app.createOrder({ promise: promiseFor(router.value), priceUsd: ROUTE_FEE_USD });
    assert.ok(order.ok);
    const flowId = order.value.flow.flowId;
    const prepared = await app.prepare(order.value.known, payer.address);
    assert.ok(prepared.ok);
    const confirmed = { payTo: ESCROW, payer: payer.address, amountRaw: "100000" };
    const finalized = await app.finalize(prepared.value.known, await signPayment(payer, prepared.value.prepared.typedData), confirmed);
    assert.ok(finalized.ok);
    h.fake.fault("submit_payment", { kind: "http-before", status: 500 });
    const first = await app.submit(finalized.value.known, confirmed);
    assert.ok(first.ok);
    assert.equal(first.value.flow.stage, "submit-uncertain");
    // Before the authorization lapsed, the app cannot prepare it again.
    const early = await app.prepare(order.value.known, payer.address);
    assert.equal(!early.ok && early.error, "already_submitted");
    h.advance(5 * 60_000 + 62_000);
    // The app prepares again (its own call), signs the new authorization, and pays.
    const again = await app.prepare(order.value.known, payer.address);
    assert.ok(again.ok, JSON.stringify(again));
    const nonceOf = (t: Record<string, unknown>) => (t.message as { nonce: string }).nonce;
    assert.notEqual(nonceOf(again.value.prepared.typedData), nonceOf(prepared.value.prepared.typedData));
    const signature = await signPayment(payer, again.value.prepared.typedData);
    const done = await app.finalize(again.value.known, signature, confirmed);
    assert.ok(done.ok, JSON.stringify(done));
    const submitted = await app.submit(done.value.known, confirmed);
    assert.ok(submitted.ok, JSON.stringify(submitted));
    await pollUntil(h, () => h.store.get(flowId)?.register?.state === "confirmed");
    const status = await app.status(submitted.value.known, false);
    assert.ok(status.ok);
    assert.equal(paymentReady(status.value.flow), true);
    assert.equal(h.chain.sent.length, 1);
    assert.equal(h.chain.payments.size, 1, "paid once");
  } finally {
    await h.close();
  }
});

/** The last prepare answer's signing data, in HSP's other ways of writing it; `change` gets it as the fake HSP made it. */
function rewriteEip712(change: (doc: Record<string, any>) => Record<string, any>) {
  return (hsp: HspMcp): HspMcp => ({
    ...hsp,
    async callTool(name, args) {
      const answer = (await hsp.callTool(name, args)) as Record<string, any>;
      return name === "prepare_payment" ? { ...answer, eip712: change(structuredClone(answer.eip712)) } : answer;
    },
  });
}

for (const [what, change] of [
  ["the chain id as text", (doc: Record<string, any>) => ({ ...doc, domain: { ...doc.domain, chainId: String(doc.domain.chainId) } })],
  ["no EIP712Domain types", ({ types: { EIP712Domain: _domain, ...types }, ...doc }: Record<string, any>) => ({ ...doc, types })],
  ["neither", ({ types: { EIP712Domain: _domain, ...types }, ...doc }: Record<string, any>) => ({ ...doc, types, domain: { ...doc.domain, chainId: String(doc.domain.chainId) } })],
] as const) {
  test(`HSP's signing data with ${what}: the page's signature is the payer's for the relay and for HSP`, async () => {
    const h = await startHarness({ wrapHsp: rewriteEip712(change) });
    try {
      const app = appClient(h);
      const payer = privateKeyToAccount(generatePrivateKey());
      h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
      const order = await app.createOrder({ promise: promiseFor(h.router.address), priceUsd: ROUTE_FEE_USD });
      assert.ok(order.ok, JSON.stringify(order));
      const prepared = await app.prepare(order.value.known, payer.address);
      assert.ok(prepared.ok, JSON.stringify(prepared));
      // As the chat page does (typed-data.ts): the domain as it came, its types derived from its values.
      const doc = prepared.value.prepared.typedData as Record<string, any>;
      const { EIP712Domain: domainTypes, ...types } = doc.types;
      assert.equal(domainTypes.length, 4);
      const m = doc.message;
      const signature = await payer.signTypedData({
        domain: doc.domain,
        types,
        primaryType: doc.primaryType,
        message: { ...m, value: BigInt(m.value), validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore) },
      } as unknown as Parameters<typeof payer.signTypedData>[0]);
      const confirmed = { payTo: ESCROW, payer: payer.address, amountRaw: "100000" };
      const finalized = await app.finalize(prepared.value.known, signature, confirmed);
      assert.ok(finalized.ok, JSON.stringify(finalized));
      assert.equal(h.fake.stats().toolCalls.finalize_payment, 1, "HSP took the signature over its own document");
    } finally {
      await h.close();
    }
  });
}

test("app relay mode with HSP QA's own prepare: 100021 is shown, signed, confirmed, paid and registered", async () => {
  const h = await startHarness({ fake: HSP_QA_PREPARE });
  try {
    const app = appClient(h);
    const payer = privateKeyToAccount(generatePrivateKey());
    h.chain.balances.set(payer.address.toLowerCase(), 100_021n);
    const order = await app.createOrder({ promise: promiseFor(h.router.address), priceUsd: ROUTE_FEE_USD });
    assert.ok(order.ok, JSON.stringify(order));
    const { flowId } = order.value.flow;
    const prepared = await app.prepare(order.value.known, payer.address);
    assert.ok(prepared.ok, JSON.stringify(prepared));
    const typed = prepared.value.prepared.typedData as Record<string, any>;
    assert.deepEqual([prepared.value.prepared.amountRaw, typed.message.value, prepared.value.prepared.balanceSufficient], ["100021", "100021", true]);
    assert.equal((h.store.get(flowId)!.prepared!.eip712 as Record<string, any>).domain.chainId, "0xaa36a7", "the relay holds HSP's own text");
    assert.equal(typed.domain.chainId, CHAIN_ID);
    const signature = await signPayment(payer, typed);

    // The relay refuses the fee's own figure at both confirmations: the person confirmed 100021.
    const post = (step: string, body: unknown) => call(h.url, "POST", `/v1/orders/${flowId}/${step}`, body);
    const atFee = { pay_to: ESCROW, payer: payer.address, token_total_raw: "100000" };
    assert.equal((await post("finalize", { signature, confirmed: atFee })).body.error, "confirmation_mismatch");
    const confirmed = { payTo: ESCROW, payer: payer.address, amountRaw: "100021" };
    const finalized = await app.finalize(prepared.value.known, signature, confirmed);
    assert.ok(finalized.ok, JSON.stringify(finalized));
    assert.equal((await post("submit", { confirmed: atFee })).body.error, "confirmation_mismatch");
    const submitted = await app.submit(finalized.value.known, confirmed);
    assert.ok(submitted.ok, JSON.stringify(submitted));
    await pollUntil(h, () => h.store.get(flowId)?.register?.state === "confirmed");
    const status = await app.status(submitted.value.known, false);
    assert.ok(status.ok, JSON.stringify(status));
    assert.deepEqual([status.value.flow.amountRaw, status.value.flow.registered, paymentReady(status.value.flow)], ["100021", true, true]);
    assert.deepEqual(h.chain.sent.map((s) => s.amount), [100_021n]);
    assert.deepEqual([...h.chain.payments.values()].map((p) => p.transfers.map((t) => t.value)), [[100_021n]]);
    assert.equal(h.chain.balances.get(payer.address.toLowerCase()), 0n, "not a unit more");
  } finally {
    await h.close();
  }
});

test("the relay and the app take the same amounts: 1% of the fee either way, to the unit", async () => {
  for (const [tokenTotalRaw, taken] of [["98999", false], ["99000", true], ["100021", true], ["101000", true], ["101001", false]] as const) {
    const h = await startHarness({ fake: { ...HSP_QA_PREPARE, tokenTotalRaw } });
    try {
      const payer = privateKeyToAccount(generatePrivateKey());
      h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
      const order = await appClient(h).createOrder({ promise: promiseFor(h.router.address), priceUsd: ROUTE_FEE_USD });
      assert.ok(order.ok);
      const relay = await call(h.url, "POST", `/v1/orders/${order.value.flow.flowId}/prepare`, { payer: payer.address });
      assert.deepEqual([relay.status, relay.body.error], taken ? [200, undefined] : [502, "prepare_amount_mismatch"], `relay ${tokenTotalRaw}`);
      const app = await appClient(h).prepare(order.value.known, payer.address);
      assert.equal(app.ok, taken, `app ${tokenTotalRaw}: ${JSON.stringify(app)}`);
    } finally {
      await h.close();
    }
  }
});

test("a wrong shared secret is refused before HSP is called", async () => {
  const h = await startHarness();
  try {
    const before = h.fake.stats().httpRequests;
    const app = appClient(h, "w".repeat(40));
    const router = await app.routerAddress();
    assert.equal(!router.ok && router.error, "relay_unauthorized");
    const order = await app.createOrder({ promise: promiseFor(h.router.address), priceUsd: ROUTE_FEE_USD });
    assert.equal(!order.ok && order.error, "relay_unauthorized");
    assert.equal(h.fake.stats().httpRequests, before);
  } finally {
    await h.close();
  }
});

test("the app refuses a relay paying another escrow, and the relay names its router on /v1/router", async () => {
  const h = await startHarness();
  try {
    const other = createRelayHspClient({ url: h.url, secret: SECRET, escrow: TOKEN, chainId: CHAIN_ID, token: TOKEN, decimals: 6 });
    const router = await other.routerAddress();
    assert.equal(!router.ok && router.error, "relay_wrong_escrow");
    // The relay reports the promise it signed in the app's JSON form, seller included.
    const app = appClient(h);
    const order = await app.createOrder({ promise: promiseFor(h.router.address), priceUsd: ROUTE_FEE_USD });
    assert.ok(order.ok);
    const stored = h.store.get(order.value.flow.flowId)!;
    assert.equal(promiseFromJson(stored.promise)?.seller, h.router.address);
  } finally {
    await h.close();
  }
});

test("a promise about to lapse is not signed, and an app promise for another router never reaches the relay", async () => {
  const h = await startHarness();
  try {
    const app = appClient(h);
    const nowSec = Math.floor(Date.now() / 1000);
    const lapsing = { ...promiseFor(h.router.address, nowSec), expiresAt: BigInt(nowSec + 30) };
    const refused = await app.createOrder({ promise: lapsing, priceUsd: ROUTE_FEE_USD });
    assert.equal(!refused.ok && refused.error, "bad_promise");
    const before = h.fake.stats().toolCalls.create_order ?? 0;
    const foreign = await app.createOrder({ promise: promiseFor(ESCROW), priceUsd: ROUTE_FEE_USD });
    assert.equal(!foreign.ok && foreign.error, "router_mismatch");
    assert.equal(h.fake.stats().toolCalls.create_order ?? 0, before);
  } finally {
    await h.close();
  }
});
