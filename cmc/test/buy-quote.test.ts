import assert from "node:assert/strict";
import { test } from "node:test";
import { BuyQuoteMismatchError, createLifiBuyQuoter, LIFI_DIAMOND, parseBuyQuote, type BuyQuoteRequest } from "../src/buy-quote.ts";
import { NoRouteError, QuoteFailedError, UnsupportedChainError } from "../src/lifi.ts";
import { fakeFetch, lifiBuyQuoteNvdac } from "./helpers.ts";

// The recorded quote: 1 USDC -> NVDAc on Base, for LI.FI's docs example address.
const NVDAC = "0xb20000000000000000000078ee7ce2fE4908108C";
const BUYER = "0x552008c0f6870c2f77e5cC1d2eb9bdff03e30Ea0";
const OTHER = "0x000000000000000000000000000000000000bEEF";
const REQ: BuyQuoteRequest = { chainId: 8453, tokenAddress: NVDAC, amount: "1000000", account: BUYER };

const mismatch = (pattern: RegExp) => (err: unknown) => err instanceof BuyQuoteMismatchError && pattern.test(err.message);

test("a recorded buy quote gives the swap to send, the approval spender and the enforced minimum", () => {
  const q = parseBuyQuote(lifiBuyQuoteNvdac(), REQ);
  assert.equal(q.spender, LIFI_DIAMOND[8453]);
  assert.equal(q.tx.to, LIFI_DIAMOND[8453]);
  assert.equal(q.tx.value, "0");
  assert.ok(q.tx.data.startsWith("0x5fd9ae2e"));
  assert.deepEqual(q.pay, { address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", symbol: "USDC", decimals: 6, amount: "1000000" });
  assert.deepEqual(q.receive, { address: NVDAC, symbol: "NVDAc", decimals: 8, amount: "659474", minAmount: "656177" });
  assert.equal(q.toolName, "Nordstern Finance");
  assert.equal(q.gasUsd, 0.0048);
  assert.equal(q.feeUsd, 0.0025);
  assert.equal(q.extraFeeUsd, 0);
});

test("addresses compare without case, so a checksummed request matches a lower-case answer", () => {
  const q = parseBuyQuote(lifiBuyQuoteNvdac(), { ...REQ, account: BUYER.toLowerCase(), tokenAddress: NVDAC.toLowerCase() });
  assert.equal(q.receive.minAmount, "656177");
});

test("every field that decides where funds go must be the one asked for", () => {
  const cases: [string, (b: ReturnType<typeof lifiBuyQuoteNvdac>) => void, RegExp][] = [
    ["swap target", (b) => (b.transactionRequest!.to = OTHER), /other than LI.FI's Diamond/],
    ["approval spender", (b) => (b.estimate!.approvalAddress = OTHER), /approve a contract other/],
    ["native value", (b) => (b.transactionRequest!.value = "0x1"), /native coin/],
    ["tx chain", (b) => (b.transactionRequest!.chainId = 1), /another chain/],
    ["tx sender", (b) => (b.transactionRequest!.from = OTHER), /another sender/],
    ["action sender", (b) => (b.action!.fromAddress = OTHER), /another sender/],
    ["receiver", (b) => (b.action!.toAddress = OTHER), /another address/],
    ["pay token", (b) => (b.action!.fromToken!.address = OTHER), /USDC/],
    ["buy token", (b) => (b.action!.toToken!.address = OTHER), /requested token/],
    ["amount", (b) => (b.action!.fromAmount = "2000000"), /different amount/],
    ["estimate amount", (b) => (b.estimate!.fromAmount = "999999"), /different amount/],
    ["chain", (b) => (b.action!.toChainId = 1), /requested chain/],
    ["no data", (b) => (b.transactionRequest!.data = "0x"), /call data/],
    ["min above estimate", (b) => (b.estimate!.toAmountMin = "659475"), /above its estimate/],
    ["zero min", (b) => (b.estimate!.toAmountMin = "0"), /zero/],
    ["step slippage", (b) => delete b.routeSlippage, /route-wide/],
    ["two minimums", (b) => (b.routeSlippage!.minimumToAmount = "1"), /two different/],
    ["protected receiver", (b) => (b.routeSlippage!.toAddress = OTHER), /different delivery/],
    ["usdc decimals", (b) => (b.action!.fromToken!.decimals = 18), /USDC decimals/],
  ];
  for (const [name, change, pattern] of cases) {
    const body = lifiBuyQuoteNvdac();
    change(body);
    assert.throws(() => parseBuyQuote(body, REQ), mismatch(pattern), name);
  }
});

test("zero native value may be written as 0x0, 0x00 or 0", () => {
  for (const value of ["0x0", "0x00", "0", undefined]) {
    const body = lifiBuyQuoteNvdac();
    body.transactionRequest!.value = value;
    assert.equal(parseBuyQuote(body, REQ).tx.value, "0");
  }
});

test("chains without a recorded Diamond address cannot be bought", () => {
  assert.throws(() => parseBuyQuote(lifiBuyQuoteNvdac(), { ...REQ, chainId: 10 }), UnsupportedChainError);
});

test("the quoter asks for the buyer's own route with a route-wide minimum, and checks the answer", async () => {
  const f = fakeFetch({ "/v1/quote": { body: lifiBuyQuoteNvdac() } });
  const q = await createLifiBuyQuoter({ fetch: f.fetch, apiKey: "k" })(REQ);
  assert.equal(q.receive.minAmount, "656177");
  const p = f.seen[0]!.url.searchParams;
  assert.equal(p.get("fromChain"), "8453");
  assert.equal(p.get("toChain"), "8453");
  assert.equal(p.get("fromToken"), "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
  assert.equal(p.get("toToken"), NVDAC);
  assert.equal(p.get("fromAmount"), "1000000");
  assert.equal(p.get("fromAddress"), BUYER);
  assert.equal(p.get("toAddress"), BUYER);
  assert.equal(p.get("slippage"), "0.005");
  assert.equal(p.get("slippageScope"), "route");
  assert.equal(f.seen[0]!.headers["x-lifi-api-key"], "k");

  // An answer for someone else is refused even though LI.FI sent it.
  await assert.rejects(createLifiBuyQuoter({ fetch: f.fetch })({ ...REQ, account: OTHER }), mismatch(/another sender/));
});

test("the quoter refuses bad input before asking, and keeps LI.FI's errors apart", async () => {
  const f = fakeFetch({ "/v1/quote": { body: lifiBuyQuoteNvdac() } });
  const quote = createLifiBuyQuoter({ fetch: f.fetch });
  await assert.rejects(quote({ ...REQ, account: "0x123" }), BuyQuoteMismatchError);
  await assert.rejects(quote({ ...REQ, amount: "0" }), BuyQuoteMismatchError);
  await assert.rejects(quote({ ...REQ, amount: "1.5" }), BuyQuoteMismatchError);
  await assert.rejects(quote({ ...REQ, chainId: 137 }), UnsupportedChainError);
  assert.equal(f.seen.length, 0);

  const none = fakeFetch({ "/v1/quote": { status: 404, body: { message: "No available quotes" } } });
  await assert.rejects(createLifiBuyQuoter({ fetch: none.fetch })(REQ), NoRouteError);
  const refused = fakeFetch({ "/v1/quote": { status: 400, body: { message: "ROUTE_SLIPPAGE_UNSUPPORTED" } } });
  await assert.rejects(createLifiBuyQuoter({ fetch: refused.fetch })(REQ), (err: unknown) => err instanceof QuoteFailedError && /ROUTE_SLIPPAGE/.test(err.message));
});
