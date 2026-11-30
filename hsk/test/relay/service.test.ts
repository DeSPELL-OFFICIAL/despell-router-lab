/*
  What the relay holds to, through its HTTP API: the order, the payment request, the confirmations, the submit
  and the register.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, keccak256, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { relayPromiseInput } from "../../src/hsp.ts";
import { openFlowStore } from "../../relay/flow-store.ts";
import type { HspMcp } from "../../relay/mcp-client.ts";
import { ESCROW, call, promiseFor, signPayment, startHarness, type Harness } from "./harness.ts";

async function openOrder(h: Harness): Promise<string> {
  const answer = await call(h.url, "POST", "/v1/orders", { priceUsd: "0.10", promise: relayPromiseInput(promiseFor(h.router.address)) });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.flow.flow_id;
}

function funded(h: Harness): PrivateKeyAccount {
  const payer = privateKeyToAccount(generatePrivateKey());
  h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
  return payer;
}

async function prepareAndSign(h: Harness, flowId: string, payer: PrivateKeyAccount) {
  const prepared = await call(h.url, "POST", `/v1/orders/${flowId}/prepare`, { payer: payer.address });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const signature = await signPayment(payer, prepared.body.eip712);
  return { prepared: prepared.body, signature, confirmed: prepared.body.confirm as { pay_to: string; payer: string; token_total_raw: string } };
}

async function toFinalized(h: Harness, payer: PrivateKeyAccount) {
  const flowId = await openOrder(h);
  const { signature, confirmed } = await prepareAndSign(h, flowId, payer);
  const finalized = await call(h.url, "POST", `/v1/orders/${flowId}/finalize`, { signature, confirmed });
  assert.equal(finalized.status, 200, JSON.stringify(finalized.body));
  return { flowId, confirmed };
}

async function poll(h: Harness, rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    h.advance(16_000);
    await h.service.pollDue();
  }
}

/** Wraps the HSP client so one tool's answer can be altered, as a misbehaving HSP would. */
function tamper(tool: string, change: (answer: Record<string, any>) => Record<string, any>) {
  return (hsp: HspMcp): HspMcp => ({
    ...hsp,
    async callTool(name, args) {
      const answer = await hsp.callTool(name, args);
      return name === tool ? change(structuredClone(answer as Record<string, any>)) : answer;
    },
  });
}

test("orders: the caller cannot name the seller; settings that do not match open no order", async () => {
  const h = await startHarness();
  try {
    const promise = { ...relayPromiseInput(promiseFor(h.router.address)), seller: ESCROW };
    const named = await call(h.url, "POST", "/v1/orders", { priceUsd: "0.10", promise });
    assert.deepEqual([named.status, named.body.error], [400, "bad_promise"]);
    assert.deepEqual((await call(h.url, "POST", "/v1/orders", { priceUsd: "0.105", promise: relayPromiseInput(promiseFor(h.router.address)) })).body.error, "bad_price");
  } finally {
    await h.close();
  }
  for (const [options, status, error] of [
    [{ fake: { protocol: "permit2" as const } }, 409, "protocol_not_supported"],
    [{ chain: { decimals: 18 } }, 409, "chain_config_mismatch"],
    [{ chain: { chainId: 1 } }, 409, "chain_config_mismatch"],
    [{ chain: { registrar: getAddress("0x00000000000000000000000000000000000000aa") } }, 503, "registrar_not_ready"],
    [{ noEscrow: true }, 503, "escrow_not_configured"],
  ] as const) {
    const bad = await startHarness(options);
    try {
      const answer = await call(bad.url, "POST", "/v1/orders", { priceUsd: "0.10", promise: relayPromiseInput(promiseFor(bad.router.address)) });
      assert.deepEqual([answer.status, answer.body.error], [status, error], JSON.stringify(options));
      assert.equal(bad.fake.stats().toolCalls.create_order ?? 0, 0);
    } finally {
      await bad.close();
    }
  }
});

test("prepare: an HSP answer for another recipient, amount or payer never reaches the app", async () => {
  for (const [change, error] of [
    [(a: Record<string, any>) => ({ ...a, eip712: { ...a.eip712, message: { ...a.eip712.message, to: getAddress("0x00000000000000000000000000000000000000bb") } } }), "prepare_eip712_mismatch"],
    [(a: Record<string, any>) => ({ ...a, token_total_raw: "105000", eip712: { ...a.eip712, message: { ...a.eip712.message, value: "105000" } } }), "prepare_amount_mismatch"],
    [(a: Record<string, any>) => ({ ...a, eip712: { ...a.eip712, message: { ...a.eip712.message, value: "99000" } } }), "prepare_eip712_mismatch"],
    [(a: Record<string, any>) => ({ ...a, pay_to: getAddress("0x00000000000000000000000000000000000000bb") }), "prepare_pay_to_mismatch"],
    [(a: Record<string, any>) => ({ ...a, eip712: { ...a.eip712, domain: { ...a.eip712.domain, chainId: 1 } } }), "prepare_eip712_mismatch"],
  ] as const) {
    const h = await startHarness({ wrapHsp: tamper("prepare_payment", change) });
    try {
      const flowId = await openOrder(h);
      const payer = funded(h);
      const answer = await call(h.url, "POST", `/v1/orders/${flowId}/prepare`, { payer: payer.address });
      assert.deepEqual([answer.status, answer.body.error], [502, error]);
      assert.equal(answer.body.eip712, undefined);
      assert.equal(h.store.get(flowId)?.stage, "created");
    } finally {
      await h.close();
    }
  }
});

test("finalize: the person's confirmation, the payer's signature and balance; an expired quote needs a new prepare", async () => {
  const h = await startHarness();
  try {
    const flowId = await openOrder(h);
    const payer = funded(h);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const { prepared, signature, confirmed } = await prepareAndSign(h, flowId, payer);
    const path = `/v1/orders/${flowId}/finalize`;
    assert.equal((await call(h.url, "POST", path, { signature, confirmed: { ...confirmed, token_total_raw: "100001" } })).body.error, "confirmation_mismatch");
    assert.equal((await call(h.url, "POST", path, { signature: await signPayment(stranger, prepared.eip712), confirmed })).body.error, "signature_not_from_payer");
    assert.equal((await call(h.url, "POST", path, { signature: "0x12", confirmed })).body.error, "bad_signature");
    h.chain.balances.set(payer.address.toLowerCase(), 99_999n);
    assert.equal((await call(h.url, "POST", path, { signature, confirmed })).body.error, "insufficient_balance");
    h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
    assert.equal(h.fake.stats().toolCalls.finalize_payment ?? 0, 0, "nothing reached HSP");

    // HSP's 30043: the quote expired; the old signature is not sent again.
    h.fake.fault("finalize_payment", { kind: "gateway", code: 30043, message: "quote expired" });
    const expired = await call(h.url, "POST", path, { signature, confirmed });
    assert.deepEqual([expired.status, expired.body.error], [409, "quote_expired"]);
    assert.equal(h.store.get(flowId)?.stage, "quote-expired");
    assert.equal((await call(h.url, "POST", path, { signature, confirmed })).body.error, "wrong_stage");
    const again = await prepareAndSign(h, flowId, payer);
    assert.equal((await call(h.url, "POST", path, { signature: again.signature, confirmed: again.confirmed })).status, 200);

    // The relay's own clock past quote_expires_at: expired too.
    const other = await openOrder(h);
    const late = await prepareAndSign(h, other, payer);
    h.advance(6 * 60_000);
    assert.equal((await call(h.url, "POST", `/v1/orders/${other}/finalize`, { signature: late.signature, confirmed: late.confirmed })).body.error, "quote_expired");
  } finally {
    await h.close();
  }
});

test("submit: a certain refusal goes back to finalized; an uncertain one is never sent again and is queried", async () => {
  const h = await startHarness();
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    const path = `/v1/orders/${flowId}/submit`;
    assert.equal((await call(h.url, "POST", path, { confirmed: { ...confirmed, payer: ESCROW } })).body.error, "confirmation_mismatch");

    // Invalid arguments (-32602): HSP did not act. Back to finalized; the same submit may go again.
    h.fake.fault("submit_payment", { kind: "rpc", code: -32602, message: "Invalid arguments" });
    const refused = await call(h.url, "POST", path, { confirmed });
    assert.deepEqual([refused.status, refused.body.error], [502, "hsp_rpc_error"]);
    assert.equal(h.store.get(flowId)?.stage, "finalized");

    // HSP took it and then answered 500: uncertain. No second submit, no new prepare.
    h.fake.fault("submit_payment", { kind: "http-after", status: 500 });
    const uncertain = await call(h.url, "POST", path, { confirmed });
    assert.equal(uncertain.status, 202);
    assert.equal(uncertain.body.flow.stage, "submit-uncertain");
    assert.equal((await call(h.url, "POST", path, { confirmed })).body.error, "already_submitted");
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/prepare`, { payer: payer.address })).body.error, "already_submitted");
    const submits = h.fake.stats().toolCalls.submit_payment;

    await poll(h);
    const flow = h.store.get(flowId)!;
    assert.equal(flow.stage, "submitted");
    assert.equal(flow.register?.state, "confirmed");
    assert.equal(h.fake.stats().toolCalls.submit_payment, submits);
    assert.equal(h.chain.sent.length, 1);
  } finally {
    await h.close();
  }
});

test("register: only with attribution true; a refresh looks again; a payment reference registers one flow", async () => {
  const h = await startHarness({ fake: { attribution: false } });
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed })).status, 202);
    await poll(h);
    let flow = h.store.get(flowId)!;
    assert.ok(["payment-safe", "payment-finalized"].includes(flow.payment?.status ?? ""), "a stop state");
    assert.equal(flow.payment?.attributionVerified, false);
    assert.equal(flow.register, null);
    assert.equal(h.chain.sent.length, 0);
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/register`)).body.error, "payment_not_safe");

    // Attribution comes through: the app's refresh (or the timer) queries again and registers.
    h.fake.setAttribution(true);
    h.advance(16_000);
    const refreshed = await call(h.url, "GET", `/v1/orders/${flowId}?refresh=1`);
    assert.equal(refreshed.body.flow.payment.attribution_verified, true);
    await h.service.pollDue(); // waits for the register the refresh started
    assert.equal((await call(h.url, "GET", `/v1/orders/${flowId}`)).body.flow.register.state, "confirmed");
    flow = h.store.get(flowId)!;
    assert.equal(h.chain.sent.length, 1);
    const registration = await call(h.url, "GET", `/v1/orders/${flowId}/registration`);
    assert.equal(registration.body.register.tx_hash, flow.register?.txHash);
  } finally {
    await h.close();
  }

  // Two flows whose HSP payments name the same transaction: the second is refused.
  const shared = keccak256(toHex("one payment"));
  const twin = await startHarness({ fake: { onSubmit: async () => shared } });
  try {
    const payer = funded(twin);
    twin.chain.payments.set(shared, { status: "success", transfers: [{ from: payer.address, value: 100_000n }] });
    const first = await toFinalized(twin, payer);
    const second = await toFinalized(twin, payer);
    for (const f of [first, second]) assert.equal((await call(twin.url, "POST", `/v1/orders/${f.flowId}/submit`, { confirmed: f.confirmed })).status, 202);
    await poll(twin);
    const states = [first, second].map((f) => twin.store.get(f.flowId)!.register);
    assert.deepEqual(states.map((r) => r?.state).sort(), ["confirmed", "refused"]);
    assert.match(states.find((r) => r?.state === "refused")!.reason!, /already registered by flow/);
    assert.equal(twin.chain.sent.length, 1);
  } finally {
    await twin.close();
  }
});

test("register: the on-chain payment decides the amount; a failed send is retried by hand with the same arguments", async () => {
  const h = await startHarness();
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    let sends = 0;
    const send = h.chain.sendRegister;
    h.chain.sendRegister = async (args) => {
      sends += 1;
      if (sends === 1) throw new Error("insufficient funds for gas at https://rpc.invalid/secret-path");
      return send(args);
    };
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed })).status, 202);
    await poll(h);
    let flow = h.store.get(flowId)!;
    assert.equal(flow.register?.state, "failed");
    assert.equal(flow.register?.reason?.includes("secret-path"), false, "RPC URLs are not kept");
    const pinned = { ...flow.register! };
    await poll(h, 2);
    assert.equal(sends, 1, "a failed register waits for a person");
    const retried = await call(h.url, "POST", `/v1/orders/${flowId}/register`);
    assert.equal(retried.body.flow.register.state, "confirmed");
    flow = h.store.get(flowId)!;
    assert.deepEqual([flow.register?.buyer, flow.register?.amount, flow.register?.deadline], [pinned.buyer, pinned.amount, pinned.deadline]);
  } finally {
    await h.close();
  }

  // A payment whose transaction moved more than the payer authorized, or moved it twice, is refused.
  for (const transfers of [(from: Hex) => [{ from, value: 100_001n }], (from: Hex) => [{ from, value: 50_000n }, { from, value: 50_000n }]]) {
    const odd = await startHarness();
    try {
      const payer = funded(odd);
      const { flowId, confirmed } = await toFinalized(odd, payer);
      assert.equal((await call(odd.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed })).status, 202);
      for (const [hash] of odd.chain.payments) odd.chain.payments.set(hash, { status: "success", transfers: transfers(payer.address) });
      await poll(odd);
      assert.equal(odd.store.get(flowId)!.register?.state, "refused");
      assert.equal(odd.chain.sent.length, 0);
    } finally {
      await odd.close();
    }
  }
});

test("the app's status refresh is answered while the register waits for its receipt, and starts no second send", async () => {
  const h = await startHarness();
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    let release: () => void = () => {};
    const receipt = new Promise<void>((resolve) => (release = resolve));
    const wait = h.chain.waitRegister;
    h.chain.waitRegister = async (hash) => {
      await receipt;
      return wait(hash);
    };
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed })).status, 202);
    // Query as the app does (?refresh=1 every few seconds) until HSP says payment-safe; the register then starts.
    let last: any = null;
    for (let i = 0; i < 8 && h.store.get(flowId)?.register?.state !== "sent"; i += 1) {
      h.advance(16_000);
      last = await call(h.url, "GET", `/v1/orders/${flowId}?refresh=1`);
      assert.equal(last.status, 200);
    }
    assert.equal(h.store.get(flowId)?.register?.state, "sent", "the register is waiting for its receipt");
    for (let i = 0; i < 3; i += 1) {
      const quick = await call(h.url, "GET", `/v1/orders/${flowId}?refresh=1`);
      assert.equal(quick.status, 200, "answered at once, not after the receipt");
    }
    assert.equal(h.chain.sent.length, 1, "one send while it waits");
    release();
    await h.service.pollDue();
    assert.equal((await call(h.url, "GET", `/v1/orders/${flowId}`)).body.flow.register.state, "confirmed");
    assert.equal(h.chain.sent.length, 1);
  } finally {
    await h.close();
  }
});

test("review note 1: a payment-safe answer without tx or pay-to yet is queried again until the register can be pinned", async () => {
  const h = await startHarness({ fake: { statusPlan: ["payment-safe"] } });
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    h.fake.setHidePaymentFields(true);
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed })).status, 202);
    await poll(h, 3);
    const queried = h.fake.stats().toolCalls.query_payment ?? 0;
    assert.equal(h.store.get(flowId)?.payment?.status, "payment-safe");
    assert.equal(h.store.get(flowId)?.register, null);
    await poll(h, 3);
    assert.ok((h.fake.stats().toolCalls.query_payment ?? 0) > queried, "the timer keeps asking while tx and pay-to are empty");
    assert.equal((await call(h.url, "GET", `/v1/orders/${flowId}`)).body.flow.polling_stopped, false);
    // HSP fills them in: the next query registers.
    h.fake.setHidePaymentFields(false);
    await poll(h, 2);
    assert.equal(h.store.get(flowId)?.register?.state, "confirmed");
    const after = h.fake.stats().toolCalls.query_payment ?? 0;
    await poll(h, 3);
    assert.equal(h.fake.stats().toolCalls.query_payment ?? 0, after, "once pinned, a stop state is not asked again");
  } finally {
    await h.close();
  }
});

test("review note 1: attribution that turns true later is picked up by the timer, with no one refreshing", async () => {
  const h = await startHarness({ fake: { attribution: false, statusPlan: ["payment-safe"] } });
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    assert.equal((await call(h.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed })).status, 202);
    await poll(h, 3);
    assert.equal(h.store.get(flowId)?.payment?.attributionVerified, false);
    assert.equal(h.store.get(flowId)?.register, null);
    h.fake.setAttribution(true);
    await poll(h, 2);
    assert.equal(h.store.get(flowId)?.register?.state, "confirmed");
    assert.equal(h.chain.sent.length, 1);
  } finally {
    await h.close();
  }
});

test("review note 2: a submit that certainly never left goes back to finalized, also after a restart", async () => {
  const h = await startHarness();
  try {
    const payer = funded(h);
    // The session expired and joining again fails: tools/call was answered 404 (not run), then initialize failed.
    const first = await toFinalized(h, payer);
    h.fake.dropSessions();
    h.fake.fault("initialize", { kind: "http-before", status: 500 });
    const refused = await call(h.url, "POST", `/v1/orders/${first.flowId}/submit`, { confirmed: first.confirmed });
    assert.notEqual(refused.status, 202, JSON.stringify(refused.body));
    assert.equal(h.store.get(first.flowId)?.stage, "finalized");
    assert.equal(h.fake.stats().toolCalls.submit_payment ?? 0, 0);
    assert.equal((await call(h.url, "POST", `/v1/orders/${first.flowId}/submit`, { confirmed: first.confirmed })).status, 202, "the same submit goes once HSP answers");

    // After a restart the tool list is not cached: listing fails before any tools/call.
    const second = await toFinalized(h, payer);
    const again = h.restart();
    h.fake.dropSessions();
    h.fake.fault("initialize", { kind: "http-before", status: 500 });
    const afterRestart = await again.submitPayment(second.flowId, { confirmed: second.confirmed });
    assert.notEqual(afterRestart.status, 202, JSON.stringify(afterRestart.body));
    assert.equal(h.store.get(second.flowId)?.stage, "finalized");
    assert.equal(h.fake.stats().toolCalls.submit_payment, 1);
  } finally {
    await h.close();
  }
});

test("review note 5: a submit error counts as an expired quote only from HSP's code field, not from its text", async () => {
  const h = await startHarness();
  try {
    const payer = funded(h);
    const { flowId, confirmed } = await toFinalized(h, payer);
    h.fake.fault("submit_payment", { kind: "tool-text", text: "gateway busy, see ticket 30043" });
    const answer = await call(h.url, "POST", `/v1/orders/${flowId}/submit`, { confirmed });
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    assert.equal(h.store.get(flowId)?.stage, "submit-uncertain", "HSP may have taken it: queried, never prepared again");
    const coded = await toFinalized(h, payer);
    h.fake.fault("submit_payment", { kind: "gateway", code: 30043, message: "quote expired" });
    assert.equal((await call(h.url, "POST", `/v1/orders/${coded.flowId}/submit`, { confirmed: coded.confirmed })).body.error, "quote_expired");
  } finally {
    await h.close();
  }
});

test("review note 3: flows never submitted are dropped from the ledger after a day; submitted ones stay", async () => {
  const h = await startHarness();
  try {
    const payer = funded(h);
    const created = await openOrder(h);
    const prepared = await openOrder(h);
    await prepareAndSign(h, prepared, payer);
    const paid = await toFinalized(h, payer);
    assert.equal((await call(h.url, "POST", `/v1/orders/${paid.flowId}/submit`, { confirmed: paid.confirmed })).status, 202);
    await poll(h, 1);
    assert.ok(h.store.get(created) && h.store.get(prepared), "kept within the day");
    h.advance(25 * 60 * 60_000);
    await h.service.pollDue();
    assert.equal(h.store.get(created), null);
    assert.equal(h.store.get(prepared), null);
    assert.ok(h.store.get(paid.flowId), "a submitted payment stays");
    assert.equal((await call(h.url, "GET", `/v1/orders/${created}`)).body.error, "flow_not_found");
    assert.equal(h.restart() !== null && h.store.list().length, 1);
  } finally {
    await h.close();
  }
});

test("ledger: a file that cannot be read stops the relay instead of starting empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsk-relay-ledger-"));
  writeFileSync(join(dir, "flows.json"), "{broken");
  assert.throws(() => openFlowStore(dir), /refusing to start with an empty register ledger/);
  writeFileSync(join(dir, "flows.json"), JSON.stringify({ version: 1, flows: {}, registerKeys: { "flow:x": "x" } }));
  assert.throws(() => openFlowStore(dir), /unknown flow/);
});
