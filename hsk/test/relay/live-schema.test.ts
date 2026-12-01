/*
  HSP QA as it is (test/fixtures/hsp-qa-2026-12-01.json, read by `server.ts --probe` on 2026-12-01): get_chain_config
  lists networks and tokens side by side, and the eight tools take no argument their schema does not name.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { relayPromiseInput } from "../../src/hsp.ts";
import { HSP_QA, schemaProblem } from "../../relay/fake-hsp.ts";
import { HSP_TOOL_NAMES, X402_METHOD, fitArgsToSchema, readChainConfig, selectChainEntry } from "../../relay/hsp-tools.ts";
import type { HspMcp } from "../../relay/mcp-client.ts";
import { ESCROW, call, promiseFor, signPayment, startHarness } from "./harness.ts";

const QA = HSP_QA.chain_config;
const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as const;
const TESTNET_USDC = "0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6" as const;

test("get_chain_config as HSP QA answers it: every token is read and joined to its network by chain_id", () => {
  const { entries, skipped } = readChainConfig(QA);
  assert.deepEqual([entries.length, skipped], [11, 0]);
  assert.deepEqual(
    entries.map((e) => `${e.chainId} ${e.network} ${e.coin} ${e.decimals} ${e.protocol}`),
    [
      "11155111 sepolia USDC 6 eip3009",
      "11155111 sepolia USDT 6 permit2",
      "11155111 sepolia HSK 18 permit2",
      "11155111 sepolia USDC1 6 eip3009",
      "11155111 sepolia USDT1 6 permit2",
      "133 hashkey-testnet USDC 6 eip3009",
      "133 hashkey-testnet USDT 6 permit2",
      "97 bsc-testnet USDT 18 permit2",
      "84532 base-sepolia USDC 6 eip3009",
      "421614 arbitrum-sepolia USDT 6 permit2",
      "421614 arbitrum-sepolia USDC 6 eip3009",
    ],
  );
  // The two tokens an escrow may be deployed for. The address goes into the cart in the very text HSP sent.
  for (const [chainId, tokenAddress, network] of [
    [11155111, SEPOLIA_USDC, "sepolia"],
    [133, TESTNET_USDC, "hashkey-testnet"],
  ] as const) {
    assert.deepEqual(selectChainEntry(entries, { chainId, tokenAddress }), {
      ok: true,
      entry: { network, chainId, tokenAddress, decimals: 6, protocol: "eip3009", coin: "USDC" },
    });
  }
  assert.equal(selectChainEntry(entries, { chainId: 133, tokenAddress: SEPOLIA_USDC }).ok, false, "a token is only itself on its own chain");
  assert.equal(readChainConfig({ data: QA }).entries.length, 11, "inside `data` too");
});

test("get_chain_config: a token whose network is missing, listed twice or unnamed is dropped and counted", () => {
  const sepolia = QA.networks[0]!;
  const usdc = QA.tokens[0]!;
  assert.equal(sepolia.chain_id, usdc.chain_id);
  const { chain_id: _chain, ...chainless } = usdc;
  const none = { entries: [], skipped: 1 };
  for (const [what, raw] of [
    ["no network with its chain_id", { networks: [QA.networks[1]], tokens: [usdc] }],
    ["no chain_id of its own, though only one network is listed", { networks: [sepolia], tokens: [chainless] }],
    ["its chain_id listed twice, under two names", { networks: [sepolia, { ...sepolia, name: "sepolia-2" }], tokens: [usdc] }],
    ["its chain_id listed twice, the same network", { networks: [sepolia, sepolia], tokens: [usdc] }],
    ["its chain_id listed three times", { networks: [sepolia, sepolia, sepolia], tokens: [usdc] }],
    ["its chain_id listed twice, once as text", { networks: [sepolia, { ...sepolia, chain_id: String(sepolia.chain_id) }], tokens: [usdc] }],
    ["its network has no name", { networks: [{ ...sepolia, name: undefined }], tokens: [usdc] }],
    ["its network has only a display name", { networks: [{ chain_id: sepolia.chain_id, display_name: sepolia.display_name }], tokens: [usdc] }],
    ["no networks at all", { tokens: [usdc] }],
    ["no decimals", { networks: [sepolia], tokens: [{ ...usdc, decimals: undefined }] }],
    ["another payment protocol", { networks: [sepolia], tokens: [{ ...usdc, payment_protocol: "native" }] }],
    ["not a token", { networks: [sepolia], tokens: ["USDC"] }],
  ] as const) {
    assert.deepEqual(readChainConfig(raw), none, what);
  }
  // A network listed twice costs only its own tokens.
  const twice = readChainConfig({ networks: [...QA.networks, sepolia], tokens: QA.tokens });
  assert.deepEqual([twice.entries.length, twice.skipped], [6, 5]);
  assert.equal(selectChainEntry(twice.entries, { chainId: 11155111, tokenAddress: SEPOLIA_USDC }).ok, false);
  assert.equal(selectChainEntry(twice.entries, { chainId: 133, tokenAddress: TESTNET_USDC }).ok, true);
  // The same token twice, side by side or in both shapes: two rows, and none is picked.
  const nested = { ...sepolia, tokens: [{ coin: "USDC", address: usdc.address, decimals: 6, payment_protocol: "eip3009" }] };
  for (const raw of [
    { networks: [sepolia], tokens: [usdc, usdc] },
    { networks: [nested], tokens: [usdc] },
  ]) {
    const { entries } = readChainConfig(raw);
    assert.equal(entries.length, 2);
    assert.equal(selectChainEntry(entries, { chainId: 11155111, tokenAddress: SEPOLIA_USDC }).ok, false);
  }
});

test("get_chain_config: the guide's shape (each network holds its tokens) is read as before", () => {
  const token = { coin: "USDC", address: SEPOLIA_USDC, decimals: 6, payment_protocol: "eip3009" };
  const entry = { network: "sepolia", chainId: 11155111, tokenAddress: SEPOLIA_USDC, decimals: 6, protocol: "eip3009", coin: "USDC" };
  for (const raw of [
    { networks: [{ network: "sepolia", chain_id: 11155111, tokens: [token] }] },
    { data: { chains: [{ name: "sepolia", chainId: "11155111", tokens: [{ symbol: "USDC", contract_address: SEPOLIA_USDC, decimals: 6, protocol: "eip3009" }] }] } },
    { network: "sepolia", chain_id: 11155111, tokens: [token] },
    [{ network: "sepolia", chain_id: 11155111, tokens: [token] }],
  ]) {
    assert.deepEqual(readChainConfig(raw), { entries: [entry], skipped: 0 });
  }
});

test("every call of a whole payment fits HSP QA's schemas exactly, and the cart follows create_order's description", async () => {
  assert.deepEqual(Object.keys(HSP_QA.tools).sort(), [...HSP_TOOL_NAMES].sort());
  for (const [name, schema] of Object.entries(HSP_QA.tools)) assert.equal(schema.additionalProperties, false, name);

  const sent: { name: string; args: Record<string, unknown> }[] = [];
  const record = (hsp: HspMcp): HspMcp => ({
    ...hsp,
    async callTool(name, args) {
      sent.push({ name, args: structuredClone(args) });
      return hsp.callTool(name, args);
    },
  });
  const h = await startHarness({ wrapHsp: record });
  try {
    const payer = privateKeyToAccount(generatePrivateKey());
    h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
    const order = await call(h.url, "POST", "/v1/orders", { priceUsd: "0.10", promise: relayPromiseInput(promiseFor(h.router.address)) });
    assert.equal(order.status, 201, JSON.stringify(order.body));
    const path = `/v1/orders/${order.body.flow.flow_id}`;
    const prepared = await call(h.url, "POST", `${path}/prepare`, { payer: payer.address });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    const confirmed = prepared.body.confirm;
    const finalized = await call(h.url, "POST", `${path}/finalize`, { signature: await signPayment(payer, prepared.body.eip712), confirmed });
    assert.equal(finalized.status, 200, JSON.stringify(finalized.body));
    assert.equal((await call(h.url, "POST", `${path}/submit`, { confirmed })).status, 202);
    h.advance(16_000);
    await h.service.pollDue();

    // The relay calls six of the eight tools; get_order and estimate_fee are listed and never called.
    const called = new Set(sent.map((s) => s.name));
    assert.deepEqual([...called].sort(), ["create_order", "finalize_payment", "get_chain_config", "prepare_payment", "query_payment", "submit_payment"]);
    for (const { name, args } of sent) {
      const schema = HSP_QA.tools[name]!;
      assert.equal(schemaProblem(schema, args), null, name);
      assert.deepEqual(fitArgsToSchema({ name, inputSchema: schema }, args), { ok: true, args }, `${name}: already exact`);
    }
    const argsOf = (name: string) => sent.find((s) => s.name === name)!.args as Record<string, any>;
    assert.deepEqual(argsOf("get_chain_config"), {});
    assert.deepEqual(argsOf("prepare_payment"), { flow_id: order.body.flow.flow_id, payer: payer.address, protocol: "eip3009" });
    assert.deepEqual(argsOf("query_payment"), { flow_id: order.body.flow.flow_id, expected_merchant_name: "Test Team" }, "one of flow_id and payment_request_id");

    const create = argsOf("create_order");
    assert.deepEqual(Object.keys(create).sort(), ["cart_mandate", "merchant_name", "pay_to"]);
    assert.equal(create.pay_to, ESCROW);
    assert.match(create.pay_to, /^0x[0-9a-fA-F]{40}$/u);
    const { contents, ...beside } = create.cart_mandate;
    assert.deepEqual(beside, {}, "no merchant_authorization");
    assert.match(contents.cart_expiry, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u, "RFC3339");
    const { method_data: methods, details } = contents.payment_request;
    assert.equal(methods.length, 1);
    assert.equal(methods[0].supported_methods, "https://www.x402.org/");
    assert.equal(X402_METHOD, "https://www.x402.org/");
    // Network, chain_id, contract_address and coin are one enabled token's, in the text get_chain_config uses.
    const { pay_to, x402Version, ...token } = methods[0].data;
    assert.deepEqual([pay_to, x402Version], [ESCROW, 2]);
    const row = QA.tokens.find((t) => t.chain_id === token.chain_id && t.address === token.contract_address)!;
    const network = QA.networks.find((n) => n.chain_id === token.chain_id)!;
    assert.deepEqual(token, { network: network.name, chain_id: row.chain_id, contract_address: row.address, coin: row.symbol });
    // USD only; the items add up to the total; no surcharge.
    assert.deepEqual(details.total.amount, { currency: "USD", value: "0.10" });
    assert.deepEqual(details.display_items.map((i: { amount: unknown }) => i.amount), [{ currency: "USD", value: "0.10" }]);
    assert.equal(details.modifiers, undefined);
    assert.equal(details.id, order.body.flow.payment_request_id, "details.id becomes payment_request_id");
    // A second order of the same promise has its own order id and payment request id.
    const again = await call(h.url, "POST", "/v1/orders", { priceUsd: "0.10", promise: relayPromiseInput(promiseFor(h.router.address)) });
    assert.equal(again.status, 201);
    const second = (sent.findLast((s) => s.name === "create_order")!.args as Record<string, any>).cart_mandate.contents;
    assert.notEqual(second.id, contents.id);
    assert.notEqual(second.payment_request.details.id, details.id);
  } finally {
    await h.close();
  }
});

test("finalize and submit hand back what prepare and finalize gave, unchanged", async () => {
  const answers: Record<string, any> = {};
  const sent: Record<string, any> = {};
  const record = (hsp: HspMcp): HspMcp => ({
    ...hsp,
    async callTool(name, args) {
      sent[name] = structuredClone(args);
      const answer = await hsp.callTool(name, args);
      answers[name] = structuredClone(answer);
      return answer;
    },
  });
  const h = await startHarness({ wrapHsp: record });
  try {
    const payer = privateKeyToAccount(generatePrivateKey());
    h.chain.balances.set(payer.address.toLowerCase(), 1_000_000n);
    const order = await call(h.url, "POST", "/v1/orders", { priceUsd: "0.10", promise: relayPromiseInput(promiseFor(h.router.address)) });
    const path = `/v1/orders/${order.body.flow.flow_id}`;
    const prepared = await call(h.url, "POST", `${path}/prepare`, { payer: payer.address });
    const confirmed = prepared.body.confirm;
    const signature = await signPayment(payer, prepared.body.eip712);
    assert.equal((await call(h.url, "POST", `${path}/finalize`, { signature, confirmed })).status, 200);
    assert.equal((await call(h.url, "POST", `${path}/submit`, { confirmed })).status, 202);
    const { payment_payload, payment_mandate_contents, cart_hash } = answers.prepare_payment;
    assert.deepEqual(sent.finalize_payment, { signature, payment_payload, payment_mandate_contents, cart_hash });
    assert.deepEqual(sent.submit_payment, { payment_mandate_json: answers.finalize_payment.payment_mandate_json });
  } finally {
    await h.close();
  }
});
