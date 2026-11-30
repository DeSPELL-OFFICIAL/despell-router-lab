import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, toHex, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { compareRoutes, shortfallBps } from "../src/compare.ts";
import { parseAmount } from "../src/units.ts";
import { promiseFromJson, promiseHash, promiseToJson, promiseTypedData, verifyPromiseSignature, type RouterPromise } from "../src/promise.ts";
import { netReceived, readSimulation, NATIVE_TRANSFER_ADDRESS } from "../src/simulate.ts";
import { routeHash, tcaStructHash } from "../src/tca.ts";
import { applyNoiseBand, partialShareBps, verdictDigest, verdictDraft } from "../src/verdict.ts";
import { partialTolerance, pickSold } from "../src/seller.ts";
import { checkedCandidate, uniswapDirectRoute } from "../src/vendors.ts";
import { buildSwapCard } from "../src/swap.ts";
import type { BuyerCheck } from "../src/buyer.ts";

test("shortfall rounds up so any shortfall is at least 1 bps", () => {
  assert.equal(shortfallBps(1000n, 1000n), 0);
  assert.equal(shortfallBps(999_999n, 1_000_000n), -1);
  assert.equal(shortfallBps(998_000n, 1_000_000n), -20);
  assert.equal(shortfallBps(0n, 1_000_000n), -10_000);
  assert.equal(shortfallBps(5n, 0n), null);
});

test("a tie with the sold route makes the sold route the best", () => {
  const c = compareRoutes([{ kind: "ok", out: 100n }, { kind: "ok", out: 100n }, { kind: "reverted" }], 10, 1);
  assert.equal(c.bestIndex, 1);
  assert.deepEqual(c.judgements.map((j) => j.verdict), ["best", "best", "reverted"]);
  const none = compareRoutes([{ kind: "ok", out: 0n }, { kind: "reverted" }], 10);
  assert.equal(none.bestIndex, null);
  assert.deepEqual(none.judgements[0], { verdict: "worse", diffBps: null });
});

test("verdict: noise band, partial share, clamping, refund on revert", () => {
  assert.deepEqual(applyNoiseBand({ verdict: "within_tolerance", diffBps: -2 }), { verdict: "best", noiseBand: true });
  assert.deepEqual(applyNoiseBand({ verdict: "worse", diffBps: -3 }), { verdict: "worse", noiseBand: false });
  assert.equal(verdictDraft({ verdict: "best", diffBps: 0 }, 100_000n).sellerShareBps, 10_000);
  const partial = verdictDraft({ verdict: "within_tolerance", diffBps: -19 }, 100_000n);
  assert.equal(partial.kind, "partial");
  assert.equal(partial.sellerShareBps, 6_200);
  assert.equal(partial.sellerAmount, 62_000n);
  assert.equal(partial.buyerAmount, 38_000n);
  assert.deepEqual(partialShareBps(-60), { share: 1, clamped: true });
  const reverted = verdictDraft({ verdict: "reverted", diffBps: null }, 100_000n);
  assert.equal(reverted.kind, "refund");
  assert.equal(reverted.buyerAmount, 100_000n);
  // Odd amounts: the seller's share rounds down, the buyer gets the rest.
  const odd = verdictDraft({ verdict: "within_tolerance", diffBps: -7 }, 99_999n);
  assert.equal(odd.sellerAmount + odd.buyerAmount, 99_999n);
});

/*
  Shared vectors: contracts/test/BestExecutionEscrow.t.sol asserts the same three hashes,
  so the TypeScript side and the contract hash a TCA record and a verdict identically.
*/
const VECTOR_TCA = {
  chainId: "8453",
  blockNumber: "64143677",
  routeHash: keccak256(toHex("sold route")),
  bestRouteHash: keccak256(toHex("best route")),
  routeOut: "2988771109861173",
  bestOut: "2992061196705524",
  diffBps: -11,
} as const;

test("TCA struct hash and verdict digest match the contract's vectors", () => {
  assert.equal(
    tcaStructHash({
      chainId: 8453n,
      blockNumber: 64143677n,
      routeHash: VECTOR_TCA.routeHash,
      bestRouteHash: VECTOR_TCA.bestRouteHash,
      routeOut: 2988771109861173n,
      bestOut: 2992061196705524n,
      diffBps: -11,
    }),
    "0x0bc27bd0ff65284a5d43de17786271017e2a0860f8ea376403165b2f7792b4d8",
  );
  const digest = verdictDigest({
    orderId: keccak256(toHex("despell-hsp-flow:sim_vector")),
    buyer: "0x00000000000000000000000000000000000000B1",
    promiseHash: keccak256(toHex("promise")),
    settlementChainId: "11155111",
    escrow: "0x00000000000000000000000000000000000000E5",
    kind: 1,
    sellerShareBps: 7800,
    tca: VECTOR_TCA,
  });
  assert.equal(digest, "0x205570f779b77b7928145233f721116edfdd2980468257cc6856dcb202d49c00");
});

function samplePromise(seller: Address): RouterPromise {
  return {
    chainId: 8453n,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    blockNumber: 64_143_677n,
    promisedOut: 2_988_771_109_861_173n,
    toleranceBps: 20,
    expiresAt: 1_796_019_712n,
    seller,
    routeHash: routeHash({ to: getAddress("0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"), data: "0x1234", value: 0n }),
  };
}

test("the router's promise signature verifies, and a changed promise or another signer does not", async () => {
  const router = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const promise = samplePromise(router.address);
  const signature = await router.signTypedData(promiseTypedData(promise));
  assert.equal(await verifyPromiseSignature(promise, signature, router.address), true);
  assert.equal(await verifyPromiseSignature({ ...promise, promisedOut: promise.promisedOut + 1n }, signature, router.address), false);
  assert.equal(await verifyPromiseSignature(promise, await other.signTypedData(promiseTypedData(promise)), router.address), false);
  assert.equal(await verifyPromiseSignature(promise, "0x1234", router.address), false);
  // JSON round trip keeps the digest.
  const back = promiseFromJson(JSON.parse(JSON.stringify(promiseToJson(promise))));
  assert.ok(back);
  assert.equal(promiseHash(back), promiseHash(promise));
  assert.equal(promiseFromJson({ ...promiseToJson(promise), toleranceBps: 10_001 }), null);
});

const OWNER = "0x3304e22ddaa22bcdc5fca2269b418046ae7b566a";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WETH = "0x4200000000000000000000000000000000000006";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topic = (a: string) => `0x${"0".repeat(24)}${a.slice(2)}`;
const amount = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const transfer = (token: string, from: string, to: string, n: bigint) => ({ address: token, topics: [TRANSFER, topic(from), topic(to)], data: amount(n) });
const POOL = "0x00000000000000000000000000000000000000aa";
const leg = { from: getAddress(OWNER), sellToken: getAddress(USDC), buyToken: getAddress(WETH), sellAmount: 5_000_000n };

test("a simulation is read from its transfer logs", () => {
  const ok = readSimulation(leg, [{ calls: [{ status: "0x1", logs: [] }, { status: "0x1", gasUsed: "0x1d4c0", logs: [transfer(USDC, OWNER, POOL, 5_000_000n), transfer(WETH, POOL, OWNER, 3n * 10n ** 15n)] }] }]);
  assert.deepEqual(ok, { kind: "ok", out: 3n * 10n ** 15n, sent: 5_000_000n, gasUsed: 120_000 });
  const over = readSimulation(leg, [{ calls: [{ status: "0x1", logs: [transfer(USDC, OWNER, POOL, 5_000_001n), transfer(WETH, POOL, OWNER, 1n)] }] }]);
  assert.equal(over.kind, "reverted");
  const native = readSimulation(leg, [{ calls: [{ status: "0x1", logs: [transfer(NATIVE_TRANSFER_ADDRESS, OWNER, POOL, 1n), transfer(WETH, POOL, OWNER, 1n)] }] }]);
  assert.deepEqual(native.kind === "reverted" && native.cause, "overspent");
  const reverted = readSimulation(leg, [{ calls: [{ status: "0x1", logs: [] }, { status: "0x0", error: { message: "Too little received" }, logs: [] }] }]);
  assert.deepEqual(reverted.kind === "reverted" && reverted.reason, "Too little received");
  assert.equal(readSimulation(leg, null).kind, "unavailable");
  assert.equal(netReceived([{ address: WETH, topics: [TRANSFER, "0xbad", topic(OWNER)], data: amount(1n) }], OWNER, WETH), null);
});

test("seller scenes: partial picks a route 3 to 49 bps worse, bad the worst", () => {
  const route = (label: string) => ({ label, vendor: "LI.FI" as const, name: label, to: getAddress(POOL), data: "0x" as const, value: 0n, quotedOut: null });
  const m = (label: string, diffBps: number) => ({ route: route(label), out: BigInt(10_000 + diffBps), diffBps });
  const measured = [m("a", 0), m("b", -2), m("c", -26), m("d", -54), m("e", -108)];
  assert.equal(pickSold("good", measured, measured[0]!).pick.route.label, "a");
  const partial = pickSold("partial", measured, measured[0]!);
  assert.equal(partial.pick.route.label, "c");
  assert.equal(partial.toleranceBps, partialTolerance(-26));
  assert.equal(partial.toleranceBps, 35);
  assert.equal(pickSold("bad", measured, measured[0]!).pick.route.label, "e");
  const noWindow = pickSold("partial", [m("a", 0), m("b", -1), m("e", -108)], measured[0]!);
  assert.equal(noWindow.played, "good");
});

test("vendor answers are checked before they become routes", () => {
  const KYBER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
  const good = { chainId: 8453, label: "x", vendor: "KyberSwap" as const, to: KYBER, data: "0xabcd", value: "0", quotedOut: "123" };
  assert.ok(checkedCandidate(good));
  // Only the vendor's own router may be called or approved.
  assert.equal(checkedCandidate({ ...good, to: POOL }), null);
  assert.equal(checkedCandidate({ ...good, spender: POOL }), null);
  assert.equal(checkedCandidate({ ...good, vendor: "LI.FI" }), null);
  assert.equal(checkedCandidate({ ...good, chainId: 1 }), null);
  assert.equal(checkedCandidate({ ...good, to: "not an address" }), null);
  assert.equal(checkedCandidate({ ...good, data: "0xabc" }), null);
  assert.equal(checkedCandidate({ ...good, quotedOut: "0" }), null);
  assert.equal(checkedCandidate({ ...good, data: `0x${"00".repeat(12 * 1024 + 1)}` }), null);
});

test("amounts parse exactly or not at all", () => {
  assert.equal(parseAmount("5", 6), 5_000_000n);
  assert.equal(parseAmount("12.5", 6), 12_500_000n);
  assert.equal(parseAmount("0.0000001", 6), null);
  assert.equal(parseAmount("-1", 6), null);
  assert.equal(parseAmount("1e3", 6), null);
});

test("swap card: signs only when the route still gives at least 98% of what it gave in the comparison, through the vendor's router", async () => {
  const account = getAddress("0x00000000000000000000000000000000000000b1");
  const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
  const compared = 3_000_000_000_000_000n;
  const row = (sold: boolean, out: bigint) => ({
    label: sold ? "sold" : "buyer_kyberswap",
    sold,
    vendor: "KyberSwap" as const,
    name: "KyberSwap",
    out: out.toString(),
    diffBps: 0,
    verdict: "best" as const,
    routeHash: `0x${"0".repeat(64)}` as const,
    gasUsed: 1,
    revert: null,
  });
  const check = { blockNumber: "1", rows: [row(true, compared - 1n), row(false, compared)] } as unknown as BuyerCheck;
  const leg = { chainId: 8453, sellToken: getAddress(USDC), buyToken: getAddress(WETH), sellAmount: 5_000_000n, taker: account };
  const kyberRoute = async () => ({ ...uniswapDirectRoute(leg, "swap", 500), vendor: "KyberSwap" as const, name: "KyberSwap", to: KYBER });
  const run = (out: bigint, quoteOne = kyberRoute) =>
    buildSwapCard(
      { check, verdict: "refund", account, sellAmount: 5_000_000n },
      { rpc: { url: "http://unused.invalid" }, quoteOne, measure: async () => ({ kind: "ok", out, sent: 5_000_000n, gasUsed: 1 }) },
    );
  const good = await run((compared * 9_800n) / 10_000n);
  assert.ok(good.ok);
  assert.equal(good.card.simulation.status, "passed");
  assert.equal(good.card.compared.out.raw, compared.toString());
  const low = await run((compared * 9_800n) / 10_000n - 1n);
  assert.ok(low.ok);
  assert.equal(low.card.simulation.status, "failed");
  assert.match(low.card.simulation.reason!.untrusted_text, /98%/u);
  // A quote that calls some other contract is never turned into steps.
  const elsewhere = await run(compared, async () => ({ ...(await kyberRoute()), to: getAddress(POOL) }));
  assert.deepEqual(elsewhere, { ok: false, error: "vendor_unavailable" });
});
