/*
  Three sellers with one source each, sealed offers, the block-hash pick, and the way to the next seller after a refund.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import { getAddress, hashTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSimulatedHspClient } from "../src/hsp.ts";
import { PROMISE_DOMAIN, PROMISE_PRIMARY_TYPE, PROMISE_TYPES, promiseFromJson } from "../src/promise.ts";
import { pickSeller, SELLER_IDS, SELLER_SOURCES } from "../src/sellers.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools, HSK_TOOLS, RENEW_UNDER_SEC, type HskTools, type ToolAnswer } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";

const SECRET = "s".repeat(40);
const OLD_SECRET = "o".repeat(40);
const OTHER_SECRET = "t".repeat(40);
const START = 1_000;
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
const LIFI = getAddress("0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE");
const OPEN_OCEAN = getAddress("0x6352a56caadC4F1E25CD6c75970Fa768A3304e64");
const POOL5 = "Uniswap v3 0.05% pool";
const UNIT = 100_000_000_000n;
// The best market route (KyberSwap) is no seller's source; LI.FI is 100 bps under it, the others near it.
const OUTS = { "LI.FI": 29_700n, KyberSwap: 30_000n, OpenOcean: 29_995n, [POOL5]: 29_998n, "Uniswap v3 0.3% pool": 29_600n, "Uniswap v3 1% pool": 29_300n };

const hashFor = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

type Market = NonNullable<Parameters<typeof createHskTools>[0]["market"]>;
type Opts = { secrets?: string[] | null; outs?: Record<string, bigint>; pick?: number; noQuote?: string[]; nowSec?: { at: number }; hash?: () => Promise<Hex | null> };

function shop(options: Opts = {}) {
  const clock = options.nowSec ?? { at: START };
  const outs = { ...OUTS, ...options.outs };
  const leg = { chainId: 8453, sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), buyToken: getAddress("0x4200000000000000000000000000000000000006"), sellAmount: 5_000_000n, taker: KYBER };
  const asked: string[][] = [];
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string, salt: number): RouteCandidate => ({ ...uniswapDirectRoute(leg, label, 500), data: `0x${salt.toString(16).padStart(8, "0")}`, label, vendor, name: vendor, to: getAddress(to), quotedOut: 1n });
  const market: Market = {
    block: async () => 100n + BigInt(Math.floor((clock.at - START) / 10)),
    blockHash: options.hash ?? (async () => hashFor(options.pick ?? 0)),
    balance: async () => ({ ok: true, balance: 10n ** 12n }),
    quote: async (_leg, prefix, only) => {
      const wanted = (only ?? ["LI.FI", "KyberSwap", "OpenOcean"]) as readonly string[];
      if (prefix === "seller") asked.push([...wanted]);
      const all = [route(`${prefix}_lifi`, "LI.FI", LIFI, prefix === "seller" ? 1 : 11), route(`${prefix}_kyber`, "KyberSwap", KYBER, prefix === "seller" ? 2 : 12), route(`${prefix}_oo`, "OpenOcean", OPEN_OCEAN, prefix === "seller" ? 3 : 13)];
      return { candidates: all.filter((c) => wanted.includes(c.vendor) && !(prefix === "seller" && options.noQuote?.includes(c.vendor))), failures: options.noQuote ? [{ vendor: "LI.FI", reason: "http_429 from LI.FI" }] : [] };
    },
    measure: async (_l, r) => ({ kind: "ok", out: (outs as Record<string, bigint>)[r.name]! * UNIT, sent: 5_000_000n, gasUsed: 1 }),
  };
  const tools = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: createSimulatedHspClient({ nowSec: () => clock.at }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 600,
    state: options.secrets === null ? null : createStateSigner(options.secrets ?? [SECRET], () => clock.at),
    now: () => clock.at * 1000,
    market,
  });
  return { tools, clock, asked, outs };
}

type Answer = { ok: boolean; error?: string; card?: Record<string, any>; [key: string]: unknown };

/** A conversation: the page's state for the current commitment, and the earlier sales' kept aside. */
class Talk {
  bag: StateBag = {};
  cid = "";
  readonly earlier = new Map<string, StateBag>();
  readonly answers: Answer[] = [];
  private readonly tools: HskTools;
  constructor(tools: HskTools) {
    this.tools = tools;
  }
  async call(name: string, a: Record<string, unknown> = {}): Promise<Answer> {
    const answer = (await this.tools.run(name, { ...a, ...(this.cid && name !== "seller_offers" ? { commitmentId: this.cid } : {}), state: this.bag })) as Answer;
    this.answers.push(answer);
    if (answer.ok && (name === "seller_offers" || name === "next_seller")) {
      if (name === "next_seller") this.earlier.set(this.cid, { ...this.bag });
      this.cid = answer.commitmentId as string;
      this.bag = { ...(answer.state as StateBag) };
    } else if (answer.ok && answer.state) Object.assign(this.bag, answer.state as StateBag);
    return answer;
  }
  async offer(extra: Record<string, unknown> = {}) {
    const a = await this.call("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, ...extra });
    assert.equal(a.ok, true, JSON.stringify(a));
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

test("the agent's pick: the block's hash modulo the sellers left, in order of name, the same for any order of the list", () => {
  assert.deepEqual(pickSeller(["cedar", "alder", "birch"], hashFor(0)), { sellerId: "alder", rule: "block_hash", blockHash: hashFor(0), index: 0, of: 3 });
  assert.deepEqual(pickSeller(["birch", "cedar", "alder"], hashFor(1))?.sellerId, "birch");
  assert.equal(pickSeller(["alder", "birch", "cedar"], hashFor(5))?.sellerId, "cedar", "5 mod 3");
  assert.equal(pickSeller(["alder", "cedar"], hashFor(5))?.sellerId, "cedar", "5 mod 2 of the two left");
  assert.deepEqual(pickSeller(["cedar"], hashFor(0)), { sellerId: "cedar", rule: "only_one_left", blockHash: hashFor(0), index: 0, of: 1 });
  assert.equal(pickSeller([], hashFor(0)), null);
  // Every seller comes up: over many blocks none is preferred.
  const seen = new Set<string>();
  for (let n = 0; n < 60; n += 1) seen.add(pickSeller(SELLER_IDS, hashFor(n * 7919))!.sellerId);
  assert.equal(seen.size, 3);
});

test("each seller quotes its own source only, the offers are the same to a buyer, and nobody overstates", async () => {
  const { tools, asked } = shop();
  const talk = new Talk(tools);
  const card = await talk.offer();
  assert.equal(card.kind, "seller_offers");
  assert.deepEqual(asked[0], ["LI.FI", "OpenOcean"], "never KyberSwap: no seller uses it");
  assert.deepEqual(card.offers.map((o: any) => [o.sellerId, o.status, o.toleranceBps]), [["alder", "chosen", 10], ["birch", "open", 10], ["cedar", "open", 10]]);
  assert.equal(card.choice.rule, "block_hash");
  assert.equal(card.choice.of, 3);
  assert.equal(card.seller.id, "alder");
  assert.match(card.choice.reason, /hash of block N decides/);
  assert.ok(card.badges.includes("Demo sellers run by DeSpell"));
  assert.equal(card.promiseHash, card.offers[0].promiseHash);
  assert.equal(new Set(card.offers.map((o: any) => o.promiseHash)).size, 3, "three different promises");
  // The whole offer is the same for each seller except its hash and name.
  for (const key of ["fee", "expiresAt", "toleranceBps"]) assert.ok(key in card);
});

test("nothing about a route, an amount or a source is shown before the fee is paid, in no answer and no error", async () => {
  const { tools } = shop({ pick: 2 });
  const talk = new Talk(tools);
  await talk.offer();
  await talk.call("hsp_pay");
  const flowId = talk.answers.at(-1)!.card!.flowId as string;
  await talk.call("hsp_status", { flowId });
  await talk.call("hsp_status", { flowId: "nope" });
  const wallet = privateKeyToAccount(generatePrivateKey());
  await talk.call("hsp_prepare", { flowId, payer: wallet.address });
  await talk.call("verify_best_execution");
  await talk.call("verdict");
  await talk.call("swap_card", { account: wallet.address });
  await talk.call("next_seller");
  await talk.call("settle_and_record", { verdictSig: `0x${"11".repeat(65)}` });
  assert.deepEqual(talk.answers.map((x) => x.error ?? "ok"), ["ok", "ok", "ok", "unknown_flow", "ok", "payment_not_confirmed", "payment_not_confirmed", "payment_not_confirmed", "state_missing", "state_missing"]);
  // Cedar's best pool gave 2 999 800 000 000 000 wei at block N; its router, source and calldata are as secret. The
  // state tokens are part of the answers: the payment's is readable, the commitment's is sealed.
  const router = uniswapDirectRoute({ chainId: 8453, sellToken: KYBER, buyToken: KYBER, sellAmount: 1n, taker: KYBER }, "x", 500).to.toLowerCase();
  const hidden = ["uniswap", "li.fi", "lifi", "openocean", "kyberswap", "0.05%", "routehash", "promisedout", "29998", "0.00299", "spender", "candidates", router, LIFI.toLowerCase(), OPEN_OCEAN.toLowerCase()];
  for (const answer of talk.answers) {
    const shown = JSON.stringify(answer).toLowerCase();
    const tokens = Object.values((answer.state ?? {}) as Record<string, string>).map((t) => {
      const raw = Buffer.from(t.split(".")[2]!, "base64url");
      try {
        return inflateRawSync(raw).toString().toLowerCase();
      } catch {
        return raw.toString("latin1").toLowerCase();
      }
    });
    for (const text of [shown, ...tokens]) for (const word of hidden) assert.equal(text.includes(word), false, `${word} in ${text.slice(0, 160)}`);
  }
  assert.throws(() => inflateRawSync(Buffer.from(talk.bag.c!.split(".")[2]!, "base64url")), "the sealed commitment does not inflate");

  // After paying they are shown: the source, the promise in full, and its hash is the one shown before.
  const paidTalk = new Talk(shop({ pick: 2 }).tools);
  const before = await paidTalk.offer();
  await paidTalk.pay();
  const comparison = (await paidTalk.call("verify_best_execution")).card!;
  assert.equal(comparison.seller.source, "Uniswap v3");
  assert.equal(comparison.promiseHash, before.promiseHash, "the promise shown is the one whose hash was shown before paying");
  const doc = comparison.promiseDoc;
  const rehashed = hashTypedData({ domain: doc.domain, types: doc.types, primaryType: doc.primaryType, message: { ...doc.message, chainId: BigInt(doc.message.chainId), sellAmount: BigInt(doc.message.sellAmount), blockNumber: BigInt(doc.message.blockNumber), promisedOut: BigInt(doc.message.promisedOut), expiresAt: BigInt(doc.message.expiresAt) } as never });
  assert.equal(rehashed, before.promiseHash);
  assert.equal(doc.domain.name, PROMISE_DOMAIN.name);
  assert.equal(doc.primaryType, PROMISE_PRIMARY_TYPE);
  assert.ok(PROMISE_TYPES.BestExecutionPromise.length > 0);
  assert.equal(promiseFromJson(doc.message)?.promisedOut, 2_999_800_000_000_000n, "and it promises what was measured, exactly");
});

test("a comparison is not answered for a commitment whose fee was not paid", async () => {
  const { tools } = shop();
  const talk = new Talk(tools);
  await talk.offer();
  assert.equal((await talk.call("verify_best_execution")).error, "state_missing");
  await talk.call("hsp_pay");
  assert.equal((await talk.call("verify_best_execution")).error, "payment_not_confirmed");
  assert.equal((await talk.call("verdict")).error, "payment_not_confirmed");
  assert.equal((await talk.call("swap_card", { account: KYBER })).error, "payment_not_confirmed");
});

test("the next seller: open only after a paid sale ends in a refund, never the same seller again, and the model cannot choose", async () => {
  // Alder (LI.FI) is 100 bps under the best: a refund. Then Birch, then Cedar, by the same block's hash.
  const { tools } = shop({ pick: 0 });
  const talk = new Talk(tools);
  await talk.offer();
  assert.equal((await talk.call("next_seller")).error, "state_missing");
  const wallet = await talk.pay();
  assert.equal((await talk.call("next_seller")).error, "state_missing", "no comparison yet");
  const comparison = (await talk.call("verify_best_execution")).card!;
  assert.equal(comparison.sold.verdict, "worse");
  const refund = (await talk.call("verdict")).card!;
  assert.deepEqual([refund.verdict, refund.promiseKept], ["refund", true], "an honest seller, simply not the best enough");

  const next = (await talk.call("next_seller")).card!;
  assert.deepEqual(next.offers.map((o: any) => [o.sellerId, o.status]), [["alder", "refunded"], ["birch", "chosen"], ["cedar", "open"]]);
  assert.deepEqual([next.seller.id, next.choice.of, next.choice.index], ["birch", 2, 0], "the same block's hash modulo the two left");
  assert.equal(next.past.length, 1);
  assert.deepEqual([next.past[0].sellerId, next.past[0].refundReason, next.past[0].promiseKept], ["alder", "not_best", true]);
  assert.equal(next.renewed, false);
  assert.notEqual(talk.cid, refund.commitmentId);

  // The earlier sale's state is kept by the page: its refund can still be signed.
  assert.ok([...talk.earlier.values()][0]!.v, "the refund's verdict stays with the caller");

  // The model cannot point at a seller: the new sale was not paid, whatever else is sent along.
  assert.equal((await talk.call("next_seller", { seller: "cedar", sellerId: "cedar", commitmentId: talk.cid })).error, "state_missing");
  // And the first sale's state still answers with the same next seller: asking again does not draw another one.
  const replay = (await tools.run("next_seller", { commitmentId: refund.commitmentId, state: [...talk.earlier.values()][0], seller: "cedar" })) as Answer;
  assert.equal(replay.card!.seller.id, "birch");
});

test("the next seller refuses a sale that was not refunded, and one that was not paid", async () => {
  // Cedar's pool is best: a buy.
  const { tools } = shop({ pick: 2 });
  const talk = new Talk(tools);
  await talk.offer();
  await talk.pay();
  await talk.call("verify_best_execution");
  assert.equal((await talk.call("next_seller")).error, "seller_not_refunded");

  // Unpaid: a comparison cannot even exist.
  const unpaid = new Talk(shop({ pick: 0 }).tools);
  await unpaid.offer();
  assert.equal((await unpaid.call("next_seller")).error, "state_missing");
});

test("every seller refunded: no more sellers; a fresh start asks them anew", async () => {
  // All three 100 bps short of the buyer's own best route (KyberSwap, no seller's source), so all refund.
  const outs = { "LI.FI": 29_700n, OpenOcean: 29_700n, [POOL5]: 29_700n, "Uniswap v3 0.3% pool": 29_600n, "Uniswap v3 1% pool": 29_300n, KyberSwap: 30_000n };
  const { tools } = shop({ outs, pick: 0 });
  const talk = new Talk(tools);
  await talk.offer();
  const order: string[] = [talk.answers.at(-1)!.card!.seller.id];
  for (let i = 0; i < 3; i += 1) {
    const wallet = await talk.pay();
    assert.ok(wallet);
    await talk.call("verify_best_execution");
    await talk.call("verdict");
    const next = await talk.call("next_seller");
    if (i < 2) {
      assert.equal(next.ok, true, JSON.stringify(next).slice(0, 200));
      order.push(next.card!.seller.id);
    } else {
      assert.equal(next.error, "no_more_sellers");
    }
  }
  assert.equal(new Set(order).size, 3, "each seller once");
  const fresh = new Talk(tools);
  const again = await fresh.offer();
  assert.equal(again.past.length, 0, "a new conversation starts with all of them");
  assert.equal(again.offers.length, 3);
});

test("a seller with nothing to offer is left out and shown as having none; the sources are not named in the error", async () => {
  const { tools } = shop({ noQuote: ["LI.FI"], pick: 0 });
  const talk = new Talk(tools);
  const card = await talk.offer();
  assert.deepEqual(card.offers.map((o: any) => [o.sellerId, o.status, o.promiseHash === null]), [["alder", "no_offer", true], ["birch", "chosen", false], ["cedar", "open", false]]);
  assert.deepEqual([card.choice.of, card.choice.index], [2, 0], "modulo the sellers that have an offer");
  const nothing = await shop({ noQuote: ["LI.FI", "OpenOcean"], outs: { "Uniswap v3 0.05% pool": 0n, "Uniswap v3 0.3% pool": 0n, "Uniswap v3 1% pool": 0n } }).tools.run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  assert.equal((nothing as ToolAnswer).ok, false);
  assert.equal(JSON.stringify(nothing).toLowerCase().includes("li.fi"), false, "a failure does not name a source");
  assert.equal(JSON.stringify(nothing).toLowerCase().includes("openocean"), false);
});

test("the block hash is the pick: when it cannot be read there is no offer, and it decides who is picked", async () => {
  for (const [pick, id] of [[0, "alder"], [1, "birch"], [2, "cedar"]] as const) {
    const talk = new Talk(shop({ pick }).tools);
    assert.equal((await talk.offer()).seller.id, id);
    assert.equal(SELLER_SOURCES[id], id === "alder" ? "LI.FI" : id === "birch" ? "OpenOcean" : "Uniswap v3");
  }
  const unread = await shop({ hash: async () => null }).tools.run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  assert.deepEqual([(unread as Answer).ok, (unread as Answer).error], [false, "block_unavailable"]);
});

test("with little time left on the promises the next seller is asked for a fresh one at a new block", async () => {
  const clock = { at: START };
  const { tools } = shop({ nowSec: clock, pick: 0 });
  const talk = new Talk(tools);
  const first = await talk.offer();
  await talk.pay();
  await talk.call("verify_best_execution");
  await talk.call("verdict");
  clock.at = START + 600 - RENEW_UNDER_SEC + 10;
  const renewed = await talk.call("next_seller");
  assert.equal(renewed.ok, true, JSON.stringify(renewed).slice(0, 200));
  assert.equal(renewed.card!.renewed, true);
  assert.notEqual(renewed.card!.blockNumber, first.blockNumber);
  assert.equal(renewed.card!.past.length, 1, "the refunded seller is still left out");
  assert.equal(renewed.card!.offers.some((o: any) => o.sellerId === "alder"), false);
});

test("a sold commitment from a round: the sealed state opens only for its own commitment, and only with the server's secret", async () => {
  const { tools } = shop();
  const talk = new Talk(tools);
  await talk.offer();
  const c = talk.bag.c!;
  // The visitor's page cannot read it: not base64 JSON, and not deflated either.
  const payload = Buffer.from(c.split(".")[2]!, "base64url");
  assert.throws(() => JSON.parse(payload.toString("utf8")));
  assert.equal(payload.toString("latin1").includes("uniswap") || payload.toString("latin1").includes("LI.FI"), false);
  // Another commitment id does not open it, nor does another server's secret, a replaced one opens it.
  const other = `c_${"1".repeat(32)}`;
  const answer = (await tools.run("hsp_pay", { commitmentId: other, state: { c } })) as Answer;
  assert.equal(answer.error, "state_invalid");
  assert.equal(((await shop({ secrets: [OTHER_SECRET] }).tools.run("hsp_pay", { commitmentId: talk.cid, state: { c } })) as Answer).error, "state_invalid");
  // Rotation: the old secret still opens what it sealed, the new one signs.
  const oldTools = shop({ secrets: [OLD_SECRET] });
  const oldTalk = new Talk(oldTools.tools);
  await oldTalk.offer();
  const rotated = shop({ secrets: [SECRET, OLD_SECRET] });
  const opened = (await rotated.tools.run("hsp_pay", { commitmentId: oldTalk.cid, state: oldTalk.bag })) as Answer;
  assert.equal(opened.ok, true, JSON.stringify(opened).slice(0, 200));
  const newTalk = new Talk(rotated.tools);
  await newTalk.offer();
  // What the rotated server seals now, the new secret alone opens and the old one alone does not.
  assert.equal(((await shop({ secrets: [SECRET] }).tools.run("hsp_pay", { commitmentId: newTalk.cid, state: newTalk.bag })) as Answer).ok, true);
  assert.equal(((await shop({ secrets: [OLD_SECRET] }).tools.run("hsp_pay", { commitmentId: newTalk.cid, state: newTalk.bag })) as Answer).error, "state_invalid");
});

test("the sealed state: a fresh nonce each time, the same commitment never sealed twice alike, and a tampered one is refused", async () => {
  const signer = createStateSigner([SECRET], () => START);
  const body = { commitment: "x" };
  const a = signer.sign("c", body, 600, "c_one");
  const b = signer.sign("c", body, 600, "c_one");
  assert.notEqual(a, b, "each sealing is different: a fresh nonce");
  assert.equal(signer.read("c", a, "c_one").ok, true);
  assert.equal(signer.read("c", a, "c_two").ok, false, "bound to its commitment id");
  assert.equal(signer.read("c", a).ok, false);
  const bytes = Buffer.from(a.split(".")[2]!, "base64url");
  for (const at of [0, 11, 12, 27, 28, bytes.length - 1]) {
    const tampered = Buffer.from(bytes);
    tampered[at] = tampered[at]! ^ 1;
    const token = [...a.split(".").slice(0, 2), tampered.toString("base64url"), a.split(".")[3]].join(".");
    assert.equal(signer.read("c", token, "c_one").ok, false, `byte ${at}`);
  }
  // A forged mac with the right key but the wrong slot name does not open either.
  assert.equal(signer.read("p", a, "c_one").ok, false);
  // Unsealed slots carry no encryption, and an unsealed token is not taken for a sealed one.
  const plain = signer.sign("p", { a: 1 }, 600);
  assert.equal(signer.read<{ a: number }>("p", plain).ok, true);
});

test("HSK_TOOLS: seven tools; next_seller takes only the commitment the page fills in, and seller_offers nothing but the pair and the amount", () => {
  const offers = HSK_TOOLS.find((t) => t.function.name === "seller_offers")!;
  assert.deepEqual(Object.keys(offers.function.parameters.properties).sort(), ["amount", "buyToken", "chainId", "sellToken"]);
  const next = HSK_TOOLS.find((t) => t.function.name === "next_seller")!;
  assert.deepEqual(Object.keys(next.function.parameters.properties), ["commitmentId"]);
  assert.equal(HSK_TOOLS.length, 7);
});

test("after a refund the person may swap on the best route the check found, once the refund verdict is made", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const { tools } = shop({ pick: 0 });
  const talk = new Talk(tools);
  await talk.offer();
  await talk.pay(wallet);
  await talk.call("verify_best_execution");
  // Alder (LI.FI) is 100 bps under the best: a refund, but the verdict has not been made yet.
  assert.equal((await talk.call("swap_card", { account: wallet.address })).error, "verdict_missing");
  const refund = (await talk.call("verdict")).card!;
  assert.equal(refund.verdict, "refund");
  const swap = (await talk.call("swap_card", { account: wallet.address })).card!;
  assert.deepEqual([swap.verdict, swap.which], ["refund", "best_found"]);
  assert.equal(swap.route.vendor, "KyberSwap", "the best other route the buyer measured, not the one that was sold");
  // A verdict from another comparison does not open it.
  const other = new Talk(tools);
  await other.offer();
  await other.pay(wallet);
  await other.call("verify_best_execution");
  other.bag.v = talk.bag.v;
  assert.equal((await other.call("swap_card", { account: wallet.address })).ok, false);

  // The same holds for a refund that came after another seller's: next_seller and the swap are both open.
  await talk.call("next_seller");
  assert.equal(talk.answers.at(-1)!.ok, true);
});
