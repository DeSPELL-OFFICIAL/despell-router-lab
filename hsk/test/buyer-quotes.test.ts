/*
  When the buyer takes its own quotes. A route that could be used at block N may count against a seller; one built after
  it may not, and a buyer that could wait for a better one could wait for a refund. So the buyer's quotes are taken with
  the offers, sealed with them, and measured at block N once the fee is paid: the answer does not depend on when.
*/

import { test } from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { BASE_USDC, BASE_WETH, SIM_TAKER } from "../src/constants.ts";
import { createSimulatedHspClient, type HspClient } from "../src/hsp.ts";
import { createStateSigner, MAX_COMMITMENT_TOKEN_CHARS, type StateBag } from "../src/state.ts";
import { createHskTools, RENEW_UNDER_SEC, type HskTools } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";

const SECRET = "s".repeat(40);
const START = 1_000;
const UNIT = 100_000_000_000n;
const POOL = "Uniswap v3 0.05% pool";
const CONTRACTS = {
  "LI.FI": "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  KyberSwap: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
  OpenOcean: "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64",
} as const;
type QuoteVendor = keyof typeof CONTRACTS;
const VENDORS = Object.keys(CONTRACTS) as QuoteVendor[];
/** What every route gives at block N, near each other: any sale is a buy. */
const OUTS: Record<string, bigint> = { "LI.FI": 29_996n, KyberSwap: 30_000n, OpenOcean: 29_995n, [POOL]: 29_998n, "Uniswap v3 0.3% pool": 29_600n, "Uniswap v3 1% pool": 29_300n };
const hashFor = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const OFFER = { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 };

type Market = NonNullable<Parameters<typeof createHskTools>[0]["market"]>;
type Route = { readonly label: string; readonly name: string; readonly data: Hex };
type Options = {
  /** 0 Alder (LI.FI), 1 Birch (OpenOcean), 2 Cedar (Uniswap v3). */
  pick?: number;
  outs?: Record<string, bigint>;
  /** Vendors that do not answer the buyer. */
  buyerFails?: readonly QuoteVendor[];
  /** What a buyer route gives at block N, given the second its quote was taken. Null: it reverts; "busy": the node cannot say. */
  buyerOut?: (name: string, quotedAt: number, out: bigint) => bigint | null | "busy";
  sellerOut?: (name: string, out: bigint) => bigint | null | "busy";
  /** More calldata on the buyer's routes / the sellers' vendor routes. */
  buyerBytes?: number;
  sellerBytes?: number;
  /** How many routes each vendor gives a seller. */
  sellerRoutes?: number;
  hsp?: HspClient;
};

/** A market whose vendor calldata carries the second it was made at, so a later quote is another route. */
function shop(options: Options = {}) {
  const clock = { at: START };
  const outs = { ...OUTS, ...options.outs };
  const log: string[] = [];
  const leg = { chainId: 8453, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: 5_000_000n, taker: SIM_TAKER };
  const pad = (bytes = 0) => (bytes > 0 ? randomBytes(bytes).toString("hex") : "");
  const route = (prefix: string, vendor: QuoteVendor): RouteCandidate => ({
    ...uniswapDirectRoute(leg, `${prefix}_x`, 500),
    label: `${prefix}_${vendor.toLowerCase().replace(/[^a-z]/gu, "")}`,
    vendor,
    name: vendor,
    to: getAddress(CONTRACTS[vendor]),
    // 4 bytes: whose quote; 4 bytes: when it was taken; then whatever else.
    data: `0x${prefix === "buyer" ? "b0b0b0b0" : "5e115e11"}${clock.at.toString(16).padStart(8, "0")}${pad(prefix === "buyer" ? options.buyerBytes : options.sellerBytes)}`,
    quotedOut: 1n,
  });
  const market: Market = {
    block: async () => {
      log.push("block");
      return 100n + BigInt(Math.floor((clock.at - START) / 10));
    },
    blockHash: async () => hashFor(options.pick ?? 0),
    balance: async () => ({ ok: true, balance: 10n ** 12n }),
    quote: async (_leg, prefix, only) => {
      log.push(`quote:${prefix}`);
      // The buyer's answers come later than the sellers': block N waits for both.
      if (prefix === "buyer") await new Promise((r) => setTimeout(r, 5));
      log.push(`quoted:${prefix}`);
      const wanted = (only ?? VENDORS) as readonly string[];
      const failing = prefix === "buyer" ? (options.buyerFails ?? []) : [];
      return {
        candidates: VENDORS.filter((v) => wanted.includes(v) && !failing.includes(v)).flatMap((v) => Array.from({ length: prefix === "seller" ? (options.sellerRoutes ?? 1) : 1 }, () => route(prefix, v))),
        failures: failing.map((vendor) => ({ vendor, reason: `http_429 from ${vendor}` })),
      };
    },
    measure: async (_l, r: Route) => {
      log.push(`measure:${r.label}`);
      const base = outs[r.name]! * UNIT;
      const buyers = r.data.startsWith("0xb0b0b0b0");
      const given = buyers ? (options.buyerOut ?? ((_n, _t, out) => out))(r.name, Number.parseInt(r.data.slice(10, 18), 16), base) : (options.sellerOut ?? ((_n, out) => out))(r.name, base);
      if (given === "busy") return { kind: "unavailable", blockUnavailable: false, reason: "node busy" };
      return given === null ? { kind: "reverted", cause: "execution", reason: "execution reverted", gasUsed: null } : { kind: "ok", out: given, sent: 5_000_000n, gasUsed: 1 };
    },
  };
  let orders = 0;
  const sim = options.hsp ?? createSimulatedHspClient({ nowSec: () => clock.at });
  const signer = createStateSigner([SECRET], () => clock.at);
  const tools = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: { ...sim, createOrder: async (input) => (orders++, sim.createOrder(input)) },
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 600,
    state: signer,
    now: () => clock.at * 1000,
    market,
  });
  return { tools, clock, log, signer, orders: () => orders };
}

type Answer = { ok: boolean; error?: string; card?: Record<string, any>; [key: string]: unknown };

class Talk {
  bag: StateBag = {};
  cid = "";
  readonly answers: Answer[] = [];
  private readonly tools: HskTools;
  constructor(tools: HskTools) {
    this.tools = tools;
  }
  async call(name: string, a: Record<string, unknown> = {}): Promise<Answer> {
    const answer = (await this.tools.run(name, { ...a, ...(this.cid && name !== "seller_offers" ? { commitmentId: this.cid } : {}), state: this.bag })) as Answer;
    this.answers.push(answer);
    if (answer.ok && (name === "seller_offers" || name === "next_seller")) {
      this.cid = answer.commitmentId as string;
      this.bag = { ...(answer.state as StateBag) };
    } else if (answer.ok && answer.state) Object.assign(this.bag, answer.state as StateBag);
    return answer;
  }
  async offer() {
    const a = await this.call("seller_offers", OFFER);
    assert.equal(a.ok, true, JSON.stringify(a).slice(0, 300));
    return a.card!;
  }
  async pay(wallet: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey())) {
    const payment = (await this.call("hsp_pay")).card!;
    const prepared = (await this.call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address })).card!;
    const typed = prepared.typedData;
    const signature = await wallet.signTypedData({ domain: typed.domain, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: BigInt(typed.message.amount) } });
    const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
    await this.call("hsp_finalize", { flowId: payment.flowId, signature, confirmed });
    assert.equal((await this.call("hsp_submit", { flowId: payment.flowId, confirmed })).card!.ready, true);
    return wallet;
  }
}

/** A quote taken later gives more at block N than any route that could be used then: 1 bps for every 5 seconds. */
const laterIsBetter = (_name: string, quotedAt: number, out: bigint) => out + (out * BigInt(Math.floor((quotedAt - START) / 5))) / 10_000n;

test("the same sale gives the same comparison and verdict whether it is checked at once, after 20 s or after 150 s", async () => {
  for (const pick of [0, 1, 2]) {
    const seen: { rows: unknown; verdict: string; share: number }[] = [];
    for (const wait of [0, 20, 150, 500]) {
      const { tools, clock } = shop({ pick, buyerOut: laterIsBetter });
      const talk = new Talk(tools);
      await talk.offer();
      await talk.pay();
      clock.at = START + wait;
      const comparison = (await talk.call("verify_best_execution")).card!;
      const verdict = (await talk.call("verdict")).card!;
      seen.push({ rows: comparison.rows.map((r: any) => [r.source, r.name, r.out?.raw ?? null, r.diffBps, r.verdict]), verdict: verdict.verdict, share: verdict.sellerShareBps });
    }
    for (const s of seen) assert.deepEqual(s, seen[0], `seller ${pick}: waiting changed the answer`);
    assert.equal(seen[0]!.verdict, "buy");
  }
});

test("asking again later, on the same payment, does not draw a better comparison", async () => {
  const { tools, clock } = shop({ pick: 0, buyerOut: laterIsBetter });
  const talk = new Talk(tools);
  await talk.offer();
  await talk.pay();
  const rows = async () => (await talk.call("verify_best_execution")).card!.rows.map((r: any) => [r.source, r.name, r.routeHash, r.out.raw]);
  const first = await rows();
  for (const at of [60, 200, 400]) {
    clock.at = START + at;
    assert.deepEqual(await rows(), first, `${at} s later`);
  }
});

test("the buyer's quotes are asked for once, with the sellers', and block N is taken after both; nothing is quoted after paying", async () => {
  const { tools, log } = shop({ pick: 2 });
  const talk = new Talk(tools);
  await talk.offer();
  assert.equal(log.filter((l) => l === "quote:buyer").length, 1);
  assert.equal(log.filter((l) => l === "quote:seller").length, 1);
  const n = log.indexOf("block");
  assert.ok(n > log.indexOf("quoted:buyer") && n > log.indexOf("quoted:seller"), log.slice(0, n + 1).join(" "));
  assert.ok(log.indexOf("quote:buyer") < log.indexOf("quoted:seller"), "asked at the same moment, not after the sellers answered");
  await talk.pay();
  await talk.call("verify_best_execution");
  await talk.call("verdict");
  assert.equal(log.filter((l) => l.startsWith("quote:")).length, 2, "no quote after the offers");
});

test("with too few of the buyer's routes there is no offer, so nobody pays for a sale that cannot be checked", async () => {
  const cases: [string, Options, string][] = [
    ["no vendor answers the buyer", { buyerFails: VENDORS }, "no_vendor_quotes"],
    ["only one answers: two routes are no comparison", { buyerFails: ["LI.FI", "OpenOcean"] }, "not_enough_candidates"],
    ["all revert", { buyerOut: () => null }, "not_enough_candidates"],
    ["all give nothing", { buyerOut: () => 0n }, "not_enough_candidates"],
    ["the node cannot measure them", { buyerOut: () => "busy" }, "not_enough_candidates"],
  ];
  for (const [what, options, error] of cases) {
    for (const pick of [0, 1, 2]) {
      const { tools, orders } = shop({ ...options, pick });
      const answer = (await tools.run("seller_offers", OFFER)) as Answer;
      assert.deepEqual([answer.ok, answer.error, "state" in answer], [false, error, false], `${what}, seller ${pick}: ${JSON.stringify(answer).slice(0, 200)}`);
      const text = JSON.stringify(answer).toLowerCase();
      for (const vendor of ["li.fi", "lifi", "kyber", "openocean", "uniswap", "429"]) assert.equal(text.includes(vendor), false, `${what}: names ${vendor}`);
      assert.equal(orders(), 0);
    }
  }
  // One that gives something and two that give nothing are two routes with Alder's own: no comparison either.
  const one = (await shop({ pick: 0, buyerOut: (name, _t, out) => (name === "KyberSwap" ? out : 0n) }).tools.run("seller_offers", OFFER)) as Answer;
  assert.deepEqual([one.ok, one.error], [false, "not_enough_candidates"]);
  // Two that give something are enough: an offer, and after paying a comparison.
  const { tools } = shop({ pick: 0, buyerOut: (name, _t, out) => (name === "LI.FI" ? 0n : out) });
  const talk = new Talk(tools);
  await talk.offer();
  await talk.pay();
  assert.equal((await talk.call("verify_best_execution")).ok, true);
});

test("the buyer's rows are not shown before the fee is paid: not in an answer, not in an error, not in a token that can be read", async () => {
  // The buyer's routes give numbers of their own, and one vendor fails.
  const { tools } = shop({ pick: 2, buyerFails: ["OpenOcean"], buyerOut: (name, _t, out) => (name === "KyberSwap" ? out + 123_456_789n : out + 987_654_321n) });
  const talk = new Talk(tools);
  await talk.offer();
  const flowId = ((await talk.call("hsp_pay")).card!.flowId as string) ?? "";
  await talk.call("hsp_status", { flowId });
  const wallet = privateKeyToAccount(generatePrivateKey());
  await talk.call("hsp_prepare", { flowId, payer: wallet.address });
  await talk.call("verify_best_execution");
  await talk.call("verdict");
  await talk.call("swap_card", { account: wallet.address });
  await talk.call("next_seller");
  const hidden = ["b0b0b0b0", "buyer_", "kyberswap", "li.fi", "lifi", "openocean", "http_429", "3000000123456789", "2999600987654321", "0.0030000001", "\"rows\"", ...Object.values(CONTRACTS).map((c) => c.toLowerCase())];
  for (const answer of talk.answers) {
    const tokens = Object.values((answer.state ?? {}) as Record<string, string>).map((t) => {
      const raw = Buffer.from(t.split(".")[2]!, "base64url");
      try {
        return inflateRawSync(raw).toString().toLowerCase();
      } catch {
        return raw.toString("latin1").toLowerCase();
      }
    });
    for (const text of [JSON.stringify(answer).toLowerCase(), ...tokens]) for (const word of hidden) assert.equal(text.includes(word), false, `${word} in ${text.slice(0, 160)}`);
  }
  assert.throws(() => inflateRawSync(Buffer.from(talk.bag.c!.split(".")[2]!, "base64url")), "sealed");

  // After paying they are.
  const paid = new Talk(tools);
  await paid.offer();
  await paid.pay();
  const card = (await paid.call("verify_best_execution")).card!;
  assert.deepEqual(card.rows.filter((r: any) => r.source === "buyer").map((r: any) => r.name).sort(), ["KyberSwap", "LI.FI"]);
  assert.deepEqual(card.vendorFailures.map((f: any) => f.vendor), ["OpenOcean"]);
});

test("the buyer's routes are never left out to make the state smaller; what does not fit is refused before paying", async () => {
  // Room is made from the sellers' routes that are not sold.
  const fits = shop({ pick: 2, buyerBytes: 8 * 1024 });
  const talk = new Talk(fits.tools);
  await talk.offer();
  assert.ok(talk.bag.c!.length <= MAX_COMMITMENT_TOKEN_CHARS, `${talk.bag.c!.length}`);
  await talk.pay();
  const card = (await talk.call("verify_best_execution")).card!;
  assert.equal(card.rows.filter((r: any) => r.source === "buyer").length, 3, "all three of the buyer's");
  // 3 x 12 KB that does not compress is 48 KB in base64: refused, and no order opened.
  const tooLarge = shop({ pick: 2, buyerBytes: 12 * 1024 - 8 });
  const answer = (await tooLarge.tools.run("seller_offers", OFFER)) as Answer;
  assert.deepEqual([answer.ok, answer.error, "state" in answer], [false, "commitment_too_large", false]);
  assert.equal(tooLarge.orders(), 0);
});

test("making room never leaves a sale with too few routes to compare", async () => {
  // The buyer has one route, and Alder four of 5 KB: at least two of Alder's must stay (room is made from Birch's), or
  // nothing is offered (9 KB each: two of Alder's and two of Birch's do not fit).
  for (const [sellerBytes, offered] of [[5 * 1024, true], [9 * 1024, false]] as const) {
    for (const pick of [0, 1, 2]) {
      const { tools, orders } = shop({ pick, buyerFails: ["LI.FI", "OpenOcean"], sellerRoutes: 4, sellerBytes });
      const talk = new Talk(tools);
      const answer = await talk.call("seller_offers", OFFER);
      assert.equal(answer.ok, offered, `${sellerBytes} ${pick}: ${answer.error}`);
      if (!answer.ok) {
        assert.deepEqual([answer.error, orders()], ["commitment_too_large", 0]);
        continue;
      }
      assert.ok(talk.bag.c!.length <= MAX_COMMITMENT_TOKEN_CHARS, `${talk.bag.c!.length}`);
      await talk.pay();
      const card = (await talk.call("verify_best_execution")).card!;
      assert.ok(card.rows.length >= 3, `${sellerBytes} ${pick}`);
    }
  }
});

test("a route the node did not answer for is asked for once more", async () => {
  for (const when of ["offer", "check"] as const) {
    let failNext = when === "offer";
    const { tools } = shop({
      pick: 2,
      buyerOut: (name, _t, out) => {
        if (!failNext || name !== "KyberSwap") return out;
        failNext = false;
        return "busy";
      },
    });
    const talk = new Talk(tools);
    await talk.offer();
    await talk.pay();
    if (when === "check") failNext = true;
    const card = (await talk.call("verify_best_execution")).card!;
    assert.equal(failNext, false, "it was not answered once");
    assert.deepEqual(card.rows.filter((r: any) => r.source === "buyer").map((r: any) => r.name).sort(), ["KyberSwap", "LI.FI", "OpenOcean"], when);
  }
});

test("a route of the buyer's that cannot be measured when the offers are made is left out for good, and said so after paying", async () => {
  let paid = false;
  const { tools } = shop({ pick: 2, buyerOut: (name, _t, out) => (!paid && name === "KyberSwap" ? "busy" : out) });
  const talk = new Talk(tools);
  await talk.offer();
  await talk.pay();
  paid = true;
  const card = (await talk.call("verify_best_execution")).card!;
  assert.deepEqual(card.rows.filter((r: any) => r.source === "buyer").map((r: any) => r.name).sort(), ["LI.FI", "OpenOcean"]);
  assert.deepEqual(card.vendorFailures.map((f: any) => f.vendor), ["KyberSwap"]);
});

test("the next seller is judged by the same quotes at the same block; a renewed round takes new ones", async () => {
  // KyberSwap, no seller's source, is far better: every sale is a refund.
  const outs = { KyberSwap: 31_000n };
  const { tools, clock, log } = shop({ pick: 0, outs, buyerOut: laterIsBetter });
  const talk = new Talk(tools);
  const first = await talk.offer();
  await talk.pay();
  const buyers = (card: Record<string, any>) => card.rows.filter((r: any) => r.source === "buyer").map((r: any) => [r.name, r.routeHash, r.out.raw]);
  const one = buyers((await talk.call("verify_best_execution")).card!);
  await talk.call("verdict");
  clock.at = START + 150;
  const next = (await talk.call("next_seller")).card!;
  assert.deepEqual([next.renewed, next.blockNumber], [false, first.blockNumber]);
  await talk.pay();
  assert.deepEqual(buyers((await talk.call("verify_best_execution")).card!), one, "the same routes, the same outputs");
  assert.equal(log.filter((l) => l === "quote:buyer").length, 1);
  await talk.call("verdict");
  clock.at = START + 600 - RENEW_UNDER_SEC + 10;
  const renewed = (await talk.call("next_seller")).card!;
  assert.equal(renewed.renewed, true);
  assert.equal(log.filter((l) => l === "quote:buyer").length, 2, "new offers, new quotes");
  await talk.pay();
  assert.notDeepEqual(buyers((await talk.call("verify_best_execution")).card!), one);
});

test("a sealed route the node cannot measure again: no comparison, rather than a smaller one", async () => {
  for (const which of ["buyer", "seller"] as const) {
    let paid = false;
    const busy = (name: string, out: bigint) => (paid && (which === "buyer" ? name === "KyberSwap" : name === "Uniswap v3 1% pool") ? ("busy" as const) : out);
    const { tools } = shop({ pick: 2, buyerOut: (name, _t, out) => (which === "buyer" ? busy(name, out) : out), sellerOut: (name, out) => (which === "seller" ? busy(name, out) : out) });
    const talk = new Talk(tools);
    await talk.offer();
    await talk.pay();
    paid = true;
    assert.equal((await talk.call("verify_best_execution")).error, "simulation_unavailable", which);
    paid = false;
    assert.equal((await talk.call("verify_best_execution")).ok, true, "and once the node answers, the whole comparison");
  }
});

test("a commitment sealed before the buyer's quotes were, or with altered ones, is refused", async () => {
  const { tools, signer } = shop({ pick: 2 });
  const talk = new Talk(tools);
  await talk.offer();
  const read = signer.read<Record<string, any>>("c", talk.bag.c, talk.cid);
  assert.ok(read.ok);
  const { iat: _iat, exp: _exp, ...body } = read.value;
  const reseal = (change: (round: Record<string, any>) => void) => {
    const copy = structuredClone(body);
    change(copy.round);
    return signer.sign("c", copy, 600, talk.cid);
  };
  const answer = async (c: string) => ((await tools.run("hsp_pay", { commitmentId: talk.cid, state: { c } })) as Answer).error ?? "ok";
  assert.equal(await answer(reseal(() => {})), "ok", "the same body resealed reads");
  assert.equal(await answer(reseal((r) => delete r.buyer)), "state_invalid");
  assert.equal(await answer(reseal((r) => (r.buyer.routes = []))), "state_invalid");
  assert.equal(await answer(reseal((r) => (r.buyer.routes[0].data = "0xb0b0b0b0ffffffff"))), "state_invalid", "its hash no longer matches");
  assert.equal(await answer(reseal((r) => (r.buyer.routes[0].to = "0x1"))), "state_invalid");
  assert.equal(await answer(reseal((r) => (r.buyer.failures = "none"))), "state_invalid");
  assert.equal(await answer(reseal((r) => (r.buyer.sellAmount = "4000000"))), "state_invalid", "quotes for another amount than the promise's");
  assert.equal(await answer(reseal((r) => (r.buyer.routes = Array(4).fill(r.buyer.routes[0])))), "state_invalid", "more than there are vendors");
});
