import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  createRelayHspClient,
  createSimulatedHspClient,
  orderIdForFlow,
  paymentReady,
  relayUrlAllowed,
  SIMULATED_DOMAIN,
  type HspClient,
} from "../src/hsp.ts";
import { promiseFromJson, promiseHash, promiseToJson, promiseTypedData, type RouterPromise } from "../src/promise.ts";
import { routeHash } from "../src/tca.ts";
import type { Fetch } from "../src/rpc.ts";

const ESCROW = getAddress("0x00000000000000000000000000000000000000e5");
const TOKEN = getAddress("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");
const CHAIN = 11155111;
const SECRET = "s".repeat(40);
const NOW = 1_796_019_200;

function promiseFor(seller: Address): RouterPromise {
  return {
    chainId: 8453n,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    blockNumber: 64_143_677n,
    promisedOut: 2_988_771_109_861_173n,
    toleranceBps: 10,
    expiresAt: BigInt(NOW + 600),
    seller,
    routeHash: routeHash({ to: ESCROW, data: "0x12", value: 0n }),
  };
}

test("simulated HSP: the payment signs a no-value message and confirms only for the payer", async () => {
  const payer = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const hsp = createSimulatedHspClient({ nowSec: () => NOW });
  const router = await hsp.routerAddress();
  assert.ok(router.ok);
  const order = await hsp.createOrder({ promise: promiseFor(router.value), priceUsd: "0.10" });
  assert.ok(order.ok);
  assert.equal(order.value.flow.orderId, orderIdForFlow(order.value.flow.flowId));
  assert.equal(order.value.flow.promiseSignature, null);
  const prepared = await hsp.prepare(order.value.known, payer.address);
  assert.ok(prepared.ok);
  const typed = prepared.value.prepared.typedData as { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
  assert.deepEqual(typed.domain, SIMULATED_DOMAIN);
  assert.equal("chainId" in typed.domain || "verifyingContract" in typed.domain, false, "no chain, no contract: the signature authorizes nothing");
  assert.equal(prepared.value.prepared.amountRaw, "100000");
  const sign = (who: typeof payer) =>
    who.signTypedData({ domain: SIMULATED_DOMAIN, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment as never }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: 100_000n } as never });
  const confirmed = { payTo: prepared.value.prepared.payTo, payer: payer.address, amountRaw: "100000" };
  const known = prepared.value.known;
  const wrong = await hsp.finalize(known, await sign(stranger), confirmed);
  assert.equal(!wrong.ok && wrong.error, "signature_not_from_payer");
  const done = await hsp.finalize(known, await sign(payer), confirmed);
  assert.ok(done.ok);
  // Nothing is kept between calls: submitting with the state from before finalize is refused, with the new one it goes.
  assert.equal(((await hsp.submit(known, confirmed)) as { error?: string }).error, "wrong_stage");
  const submitted = await hsp.submit(done.value.known, confirmed);
  assert.ok(submitted.ok);
  assert.equal(paymentReady(submitted.value.flow), true);
  assert.equal(submitted.value.flow.payer, payer.address);
  // A second client (another server instance) carries on from the same state.
  const other = createSimulatedHspClient({ nowSec: () => NOW });
  const again = await other.status(submitted.value.known, false);
  assert.ok(again.ok);
  assert.equal(paymentReady(again.value.flow), true);
});

type FakeRelay = { fetch: Fetch; requests: { path: string; auth: string | null; body: unknown }[] };

/** A stand-in for the seller's relay VM, answering in the shapes of its HTTP API. */
function fakeRelay(options: { routerKey: Hex; tamper?: "promise" | "signature" | "escrow" | "token" | "amount" | "recipient" | "decimals" }): FakeRelay {
  const router = privateKeyToAccount(options.routerKey);
  const other = privateKeyToAccount(generatePrivateKey());
  const requests: FakeRelay["requests"] = [];
  let flow: Record<string, unknown> | null = null;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const auth = new Headers(init?.headers).get("authorization");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ path: url.pathname, auth, body });
    if (auth !== `Bearer ${SECRET}`) return reply(401, { ok: false, error: "unauthorized" });
    if (url.pathname === "/v1/router") return reply(200, { ok: true, router_address: router.address, escrow: options.tamper === "escrow" ? TOKEN : ESCROW });
    if (url.pathname === "/v1/orders" && init?.method === "POST") {
      const p = body.promise;
      const signed = promiseFromJson({ ...p, seller: router.address, ...(options.tamper === "promise" ? { promisedOut: "1" } : {}) })!;
      const signer = options.tamper === "signature" ? other : router;
      flow = {
        flow_id: "flow-1",
        order_id: orderIdForFlow("flow-1"),
        stage: "created",
        pay_to: ESCROW,
        chain_id: CHAIN,
        network: "sepolia",
        token: options.tamper === "token" ? ESCROW : TOKEN,
        // A relay that claims 18 decimals would raise the payment cap by 10^12; the client must not take it.
        decimals: options.tamper === "decimals" ? 18 : 6,
        price_usd: body.priceUsd,
        promise: promiseToJson(signed),
        promise_hash: promiseHash(signed),
        promise_signature: await signer.signTypedData(promiseTypedData(signed)),
        router_address: router.address,
        prepared: null,
        payment: null,
        register: null,
      };
      return reply(201, { ok: true, flow });
    }
    if (url.pathname === "/v1/orders/flow-1/prepare") {
      const value = options.tamper === "amount" ? "5000000" : "100000";
      flow = { ...flow, stage: "prepared", prepared: { payer: body.payer, token_total_raw: value } };
      return reply(200, {
        ok: true,
        flow,
        pay_to: ESCROW,
        payer: body.payer,
        token_total_raw: value,
        decimals: 6,
        quote_expires_at: new Date((NOW + 300) * 1000).toISOString(),
        balance_sufficient: true,
        eip712: {
          domain: { name: "USDC", version: "2", chainId: CHAIN, verifyingContract: TOKEN },
          types: {
            EIP712Domain: [
              { name: "name", type: "string" },
              { name: "version", type: "string" },
              { name: "chainId", type: "uint256" },
              { name: "verifyingContract", type: "address" },
            ],
            TransferWithAuthorization: [
              { name: "from", type: "address" },
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
              { name: "validAfter", type: "uint256" },
              { name: "validBefore", type: "uint256" },
              { name: "nonce", type: "bytes32" },
            ],
          },
          primaryType: "TransferWithAuthorization",
          message: { from: body.payer, to: options.tamper === "recipient" ? TOKEN : ESCROW, value, validAfter: "0", validBefore: String(NOW + 300), nonce: `0x${"ab".repeat(32)}` },
        },
        confirm: { pay_to: ESCROW, payer: body.payer, token_total_raw: value },
      });
    }
    if (url.pathname === "/v1/orders/flow-1/finalize") return reply(200, { ok: true, confirm: { pay_to: ESCROW, payer: body.confirmed.payer, token_total_raw: "100000" } });
    if (url.pathname === "/v1/orders/flow-1/submit") {
      flow = { ...flow, stage: "submitted", payment: { status: "payment-safe", attribution_verified: true, tx_hash: `0x${"cd".repeat(32)}` } };
      flow = {
        ...flow,
        register: { state: "confirmed", order_id: orderIdForFlow("flow-1"), buyer: body.confirmed.payer, amount: "100000", promise_hash: flow!.promise_hash },
      };
      return reply(202, { ok: true, flow });
    }
    if (url.pathname === "/v1/orders/flow-1") return reply(200, { ok: true, flow });
    return reply(404, { ok: false, error: "not_found" });
  };
  return { fetch: fetchImpl, requests };
}

function relayClient(relay: FakeRelay): HspClient {
  return createRelayHspClient({ url: "https://relay.example", secret: SECRET, escrow: ESCROW, chainId: CHAIN, token: TOKEN, decimals: 6, fetch: relay.fetch, nowSec: () => NOW });
}

test("live relay: a promise signed by the relay's router opens the order and the payment completes", async () => {
  const routerKey = generatePrivateKey();
  const relay = fakeRelay({ routerKey });
  const hsp = relayClient(relay);
  const router = await hsp.routerAddress();
  assert.ok(router.ok);
  const order = await hsp.createOrder({ promise: promiseFor(router.value), priceUsd: "0.10" });
  assert.ok(order.ok, JSON.stringify(order));
  assert.ok(order.value.flow.promiseSignature);
  const payer = getAddress("0x00000000000000000000000000000000000000b1");
  const prepared = await hsp.prepare(order.value.known, payer);
  assert.ok(prepared.ok, JSON.stringify(prepared));
  const confirmed = { payTo: ESCROW, payer, amountRaw: "100000" };
  const finalized = await hsp.finalize(prepared.value.known, `0x${"11".repeat(65)}`, confirmed);
  assert.ok(finalized.ok);
  // Another client instance (another server) continues from the carried state alone.
  const elsewhere = relayClient(relay);
  const submitted = await elsewhere.submit(finalized.value.known, confirmed);
  assert.ok(submitted.ok);
  assert.equal(paymentReady(submitted.value.flow), true);
  // A carried payment that is not this relay's (another escrow) is refused before any call.
  const before = relay.requests.length;
  const foreign = await elsewhere.status({ ...submitted.value.known, payTo: TOKEN }, false);
  assert.equal(!foreign.ok && foreign.error, "unknown_flow");
  assert.equal(relay.requests.length, before);
  // The secret only ever travels in the Authorization header.
  for (const r of relay.requests) {
    assert.equal(r.auth, `Bearer ${SECRET}`);
    assert.equal(JSON.stringify(r.body ?? "").includes(SECRET), false);
  }
});

test("live relay: a changed promise, a foreign signature or another escrow is refused", async () => {
  for (const [tamper, error] of [
    ["promise", "relay_promise_mismatch"],
    ["signature", "router_signature_invalid"],
    ["escrow", "relay_wrong_escrow"],
    ["token", "relay_wrong_escrow"],
    ["decimals", "relay_bad_response"],
  ] as const) {
    const relay = fakeRelay({ routerKey: generatePrivateKey(), tamper });
    const hsp = relayClient(relay);
    const router = await hsp.routerAddress();
    const order = router.ok ? await hsp.createOrder({ promise: promiseFor(router.value), priceUsd: "0.10" }) : router;
    assert.equal(!order.ok && order.error, error, tamper);
  }
});

test("live relay: a payment authorization for another amount or recipient never reaches the wallet", async () => {
  for (const [tamper, error] of [
    ["amount", "payment_wrong_amount"],
    ["recipient", "payment_wrong_recipient"],
  ] as const) {
    const relay = fakeRelay({ routerKey: generatePrivateKey(), tamper });
    const hsp = relayClient(relay);
    const router = await hsp.routerAddress();
    assert.ok(router.ok);
    const order = await hsp.createOrder({ promise: promiseFor(router.value), priceUsd: "0.10" });
    assert.ok(order.ok);
    const prepared = await hsp.prepare(order.value.known, getAddress("0x00000000000000000000000000000000000000b1"));
    assert.equal(!prepared.ok && prepared.error, error, tamper);
  }
});

test("relay settings: https only (or localhost), and a long secret", () => {
  assert.equal(relayUrlAllowed("https://relay.example"), true);
  assert.equal(relayUrlAllowed("http://127.0.0.1:3103"), true);
  assert.equal(relayUrlAllowed("http://relay.example"), false);
  assert.equal(relayUrlAllowed("https://user:pw@relay.example"), false);
  assert.throws(() => createRelayHspClient({ url: "https://relay.example", secret: "short", escrow: ESCROW, chainId: CHAIN, token: TOKEN, decimals: 6 }));
});

test("live relay: the payment cap is the route fee, not whatever the carried payment state says", async () => {
  // Review note 3 (cac5d4e): the cap came from known.priceRaw; a payment state with a raised cap (it is signed, but
  // the cap should not rest on that alone) let a 5 USDC authorization through.
  const relay = fakeRelay({ routerKey: generatePrivateKey(), tamper: "amount" });
  const hsp = relayClient(relay);
  const router = await hsp.routerAddress();
  assert.ok(router.ok);
  const order = await hsp.createOrder({ promise: promiseFor(router.value), priceUsd: "0.10" });
  assert.ok(order.ok);
  const raised = { ...order.value.known, priceRaw: "10000000" };
  const prepared = await hsp.prepare(raised, getAddress("0x00000000000000000000000000000000000000b1"));
  assert.equal(!prepared.ok && prepared.error, "payment_wrong_amount");
});
