/*
  Which routes count for a comparison: those that gave something. A route that reverted or gave nothing is no
  comparison, so it is not counted before the fee is paid, nor after. A broken promise is a refund however many there are.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { swapRouteFor, type BuyerCheck } from "../src/buyer.ts";
import { BASE_USDC, BASE_WETH, SIM_TAKER } from "../src/constants.ts";
import { createSimulatedHspClient } from "../src/hsp.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools, MESSAGES } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";

const SECRET = "s".repeat(40);
const UNIT = 100_000_000_000n;
const POOL = "Uniswap v3 0.05% pool";
const CONTRACTS = {
  "LI.FI": "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  KyberSwap: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
  OpenOcean: "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64",
} as const;
type QuoteVendor = keyof typeof CONTRACTS;
const VENDORS = Object.keys(CONTRACTS) as QuoteVendor[];
const OUTS: Record<string, bigint> = { "LI.FI": 29_996n, KyberSwap: 30_000n, OpenOcean: 29_995n, [POOL]: 29_998n, "Uniswap v3 0.3% pool": 29_600n, "Uniswap v3 1% pool": 29_300n };
const OFFER = { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 };

/** What a route gives: base units, or "revert". `paid` is true once the fee is paid (a node that answers differently). */
type Give = (route: { readonly who: "buyer" | "seller"; readonly name: string; readonly sold: boolean; readonly paid: boolean; readonly out: bigint }) => bigint | "revert";

function shop(options: { pick: number; give?: Give; buyerFails?: readonly QuoteVendor[]; sellerFails?: readonly QuoteVendor[] }) {
  const leg = { chainId: 8453, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: 5_000_000n, taker: SIM_TAKER };
  const now = { paid: false };
  const route = (prefix: string, vendor: QuoteVendor): RouteCandidate => ({ ...uniswapDirectRoute(leg, "x", 500), label: `${prefix}_${vendor.toLowerCase().replace(/[^a-z]/gu, "")}`, vendor, name: vendor, to: getAddress(CONTRACTS[vendor]), data: (prefix === "buyer" ? "0xb0b0b0b0" : "0x5e115e11") as Hex, quotedOut: 1n });
  let orders = 0;
  const sim = createSimulatedHspClient({ nowSec: () => 1_000 });
  const tools = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: { ...sim, createOrder: async (input) => (orders++, sim.createOrder(input)) },
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 600,
    state: createStateSigner([SECRET], () => 1_000),
    now: () => 1_000_000,
    market: {
      block: async () => 100n,
      blockHash: async () => `0x${options.pick.toString(16).padStart(64, "0")}`,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_l, prefix, only) => {
        const failing = (prefix === "buyer" ? options.buyerFails : options.sellerFails) ?? [];
        return { candidates: VENDORS.filter((v) => ((only ?? VENDORS) as readonly string[]).includes(v) && !failing.includes(v)).map((v) => route(prefix, v)), failures: failing.map((vendor) => ({ vendor, reason: "http_500" })) };
      },
      measure: async (_l, r) => {
        const base = OUTS[r.name]! * UNIT;
        const given = (options.give ?? ((x) => x.out))({ who: r.data.startsWith("0xb0b0b0b0") ? "buyer" : "seller", name: r.name, sold: r.label === "sold", paid: now.paid, out: base });
        return given === "revert" ? { kind: "reverted", cause: "execution", reason: "execution reverted: no", gasUsed: null } : { kind: "ok", out: given, sent: 5_000_000n, gasUsed: 1 };
      },
    },
  });
  const bag: StateBag = {};
  let cid = "";
  type Answer = { ok: boolean; error?: string; message?: string; card?: Record<string, any>; commitmentId?: string; state?: StateBag };
  const call = async (name: string, a: Record<string, unknown> = {}) => {
    const answer = (await tools.run(name, { ...a, ...(cid ? { commitmentId: cid } : {}), state: bag })) as Answer;
    if (answer.ok && answer.state) Object.assign(bag, answer.state);
    if (answer.ok && !cid) cid = answer.commitmentId!;
    return answer;
  };
  const wallet = privateKeyToAccount(generatePrivateKey());
  const pay = async () => {
    const payment = (await call("hsp_pay")).card!;
    const prepared = (await call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address })).card!;
    const typed = prepared.typedData;
    const signature = await wallet.signTypedData({ domain: typed.domain, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: BigInt(typed.message.amount) } });
    const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
    await call("hsp_finalize", { flowId: payment.flowId, signature, confirmed });
    assert.equal((await call("hsp_submit", { flowId: payment.flowId, confirmed })).card!.ready, true);
    now.paid = true;
  };
  return { call, pay, wallet, orders: () => orders };
}

/** What the card counts before it lets the verdict be signed. */
const usable = (card: Record<string, any>) => card.rows.filter((r: any) => r.out !== null && BigInt(r.out.raw) > 0n);

test("before paying: routes of the buyer's that reverted or gave nothing do not make up the numbers", async () => {
  for (const bad of ["revert", 0n] as const) {
    for (const pick of [0, 1, 2]) {
      // KyberSwap gives something, LI.FI does not, OpenOcean did not answer: with Alder's own route that is two.
      const { call, orders } = shop({ pick, buyerFails: ["OpenOcean"], give: (r) => (r.who === "buyer" && r.name === "LI.FI" ? bad : r.out) });
      const answer = await call("seller_offers", OFFER);
      assert.deepEqual([answer.ok, answer.error, orders()], [false, "not_enough_candidates", 0], `${bad} ${pick}`);
    }
  }
});

test("before paying: a seller with three routes of its own is not offered when none of the buyer's gave anything", async () => {
  // Cedar alone (Alder and Birch have no quote): three routes, all the seller's.
  for (const bad of ["revert", 0n] as const) {
    const { call, orders } = shop({ pick: 0, sellerFails: ["LI.FI", "OpenOcean"], give: (r) => (r.who === "buyer" ? bad : r.out) });
    const answer = await call("seller_offers", OFFER);
    assert.deepEqual([answer.ok, answer.error, orders()], [false, "not_enough_candidates", 0], String(bad));
  }
});

test("before paying: with enough that gave something there is an offer, and the others are named as failures after paying, not as rows", async () => {
  for (const bad of ["revert", 0n] as const) {
    for (const pick of [0, 1, 2]) {
      const s = shop({ pick, give: (r) => (r.who === "buyer" && r.name === "LI.FI" ? bad : r.out) });
      assert.equal((await s.call("seller_offers", OFFER)).ok, true);
      await s.pay();
      const card = (await s.call("verify_best_execution")).card!;
      assert.equal(usable(card).length, card.rows.length, "every row gave something");
      assert.ok(card.rows.length >= 3);
      assert.deepEqual(card.rows.filter((r: any) => r.source === "buyer").map((r: any) => r.name).sort(), ["KyberSwap", "OpenOcean"]);
      assert.deepEqual(card.vendorFailures.map((f: any) => f.vendor), ["LI.FI"]);
      assert.match(card.vendorFailures[0].reason.untrusted_text, bad === 0n ? /gave nothing/u : /reverted/u);
      assert.equal((await s.call("verdict")).card!.verdict, "buy");
    }
  }
});

test("after paying: a promise kept, but fewer than three routes that gave something: no comparison and no verdict", async () => {
  // Only a node that answers otherwise than before can do this: the same routes at the same block.
  for (const bad of ["revert", 0n] as const) {
    const s = shop({ pick: 0, give: (r) => (r.paid && r.who === "buyer" && r.name !== "KyberSwap" ? bad : r.out) });
    const offered = (await s.call("seller_offers", OFFER)).card!;
    await s.pay();
    for (const tool of ["verify_best_execution", "verdict"]) {
      const answer = await s.call(tool);
      assert.deepEqual([answer.ok, answer.error], [false, "not_enough_candidates"], `${bad} ${tool}`);
      assert.match(answer.message!, /deadline/iu, "says where the fee goes when there is no verdict");
      // The page can count the same: the promise opened (its hash is the one shown before), the rows, and what they gave.
      const u = (answer as Record<string, any>).uncompared;
      assert.equal(u.promiseHash, offered.promiseHash);
      assert.equal(u.promiseDoc.message.promisedOut, u.promise.promised.raw);
      assert.deepEqual([u.promise.kept, u.promise.measured.raw, u.blockNumber], [true, u.promise.promised.raw, offered.blockNumber]);
      assert.deepEqual(u.rows.map((r: any) => [r.source, r.name]), [["sold", "LI.FI"], ["buyer", "LI.FI"], ["buyer", "KyberSwap"], ["buyer", "OpenOcean"]]);
      assert.equal(u.rows[0].routeHash, u.route.routeHash);
      assert.deepEqual(usable(u).map((r: any) => r.name), ["LI.FI", "KyberSwap"]);
      assert.equal("card" in answer || "state" in answer, false, "nothing to sign");
    }
  }
});

test("the words of not_enough_candidates: only the refusal after paying says a promise was kept and a fee waits", async () => {
  // Whatever refuses with it, unless it says otherwise, has been paid nothing: no promise is opened and no fee waits.
  assert.doesNotMatch(MESSAGES.not_enough_candidates!, /promise was kept|deadline|return the fee/iu);
  assert.match(MESSAGES.not_enough_candidates!, /nothing to pay/iu);
  // Before paying it says just that.
  const before = await shop({ pick: 0, buyerFails: ["LI.FI", "OpenOcean"] }).call("seller_offers", OFFER);
  assert.deepEqual([before.error, before.message], ["not_enough_candidates", MESSAGES.not_enough_candidates]);
  // After paying it says what was kept and where the fee goes.
  const s = shop({ pick: 0, give: (r) => (r.paid && r.who === "buyer" && r.name !== "KyberSwap" ? 0n : r.out) });
  await s.call("seller_offers", OFFER);
  await s.pay();
  for (const tool of ["verify_best_execution", "verdict"]) {
    const after = await s.call(tool);
    assert.equal(after.error, "not_enough_candidates", tool);
    assert.match(after.message!, /^The promise was kept, but fewer than three routes/u, tool);
    assert.match(after.message!, /deadline/iu, tool);
    assert.doesNotMatch(after.message!, /nothing to pay/iu, tool);
  }
});

test("after paying: a promise kept, and none of the buyer's own gave anything: no comparison, however many the seller has", async () => {
  const s = shop({ pick: 2, give: (r) => (r.paid && r.who === "buyer" ? 0n : r.out) });
  assert.equal((await s.call("seller_offers", OFFER)).ok, true);
  await s.pay();
  assert.equal((await s.call("verify_best_execution")).error, "not_enough_candidates");
});

test("after paying: a broken promise is a refund however many routes there are, also with none of the buyer's", async () => {
  // The sold route gives a tenth less than promised, gives nothing, or reverts; the buyer's routes fail too or do not.
  for (const broken of [(out: bigint) => (out * 9n) / 10n, () => 0n, () => "revert" as const]) {
    for (const left of [0, 1, 2, 3]) {
      const s = shop({ pick: 0, give: (r) => (!r.paid ? r.out : r.sold ? broken(r.out) : r.who === "buyer" && VENDORS.indexOf(r.name as QuoteVendor) >= left ? "revert" : r.out) });
      assert.equal((await s.call("seller_offers", OFFER)).ok, true);
      await s.pay();
      const answer = await s.call("verdict");
      const gave = broken(1_000n);
      if (left === 0 && (gave === "revert" || gave === 0n)) {
        // Nothing at all gave anything at that block: there is no best route to write in the record.
        assert.equal(answer.error, "no_best_route");
        continue;
      }
      assert.equal(answer.ok, true, `${left}: ${answer.error}`);
      assert.deepEqual([answer.card!.verdict, answer.card!.promiseKept, answer.card!.sellerShareBps], ["refund", false, 0], `${left}`);
    }
  }
});

test("after a refund the swap uses a route that gave something, or none", () => {
  const row = (label: string, out: string | null) => ({ label, sold: label === "sold", source: "buyer", vendor: "KyberSwap", name: label, out, diffBps: null, verdict: "worse", routeHash: "0x", gasUsed: null, revert: null });
  const check = (rows: unknown[]) => ({ rows }) as unknown as BuyerCheck;
  assert.equal(swapRouteFor(check([row("sold", "5"), row("a", "0"), row("b", null)]), "refund"), null);
  assert.equal(swapRouteFor(check([row("sold", "5"), row("a", "0"), row("b", "7")]), "refund")?.row.label, "b");
});
