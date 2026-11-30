/*
  Holes found by review after the sellers were written: what a hash can give away, old signed state, and promises the
  buyer must not take.
*/

import { test } from "node:test";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { askBuyerQuotes, buyerCheck, sealBuyerQuotes } from "../src/buyer.ts";
import { readCommitment, type Commitment } from "../src/commitment.ts";
import { BASE_USDC, BASE_WETH, SIM_TAKER } from "../src/constants.ts";
import { createSimulatedHspClient } from "../src/hsp.ts";
import { promiseFromJson, promiseHash, type RouterPromise } from "../src/promise.ts";
import { offerCommitment, sellerRound } from "../src/seller.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools, HSK_TOOLS, type HskTools } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";
import { routeHash } from "../src/tca.ts";
import { verdictDraft } from "../src/verdict.ts";
import { soldJudgement } from "../src/buyer.ts";

/** The widest tolerance a promise may have (the sellers use this), and how many blocks old its block may be when it is paid for. */
const PROMISE_TOLERANCE_MAX_BPS = 10;
const MAX_BLOCK_AGE = 900;
const SECRET = "s".repeat(40);
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
const LIFI = getAddress("0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE");
const OO = getAddress("0x6352a56caadC4F1E25CD6c75970Fa768A3304e64");
const POOL = "Uniswap v3 0.05% pool";
const UNIT = 100_000_000_000n;
const OUTS: Record<string, bigint> = { "LI.FI": 29_700n, KyberSwap: 30_000n, OpenOcean: 29_995n, [POOL]: 29_998n, "Uniswap v3 0.3% pool": 29_600n, "Uniswap v3 1% pool": 29_300n };
const hashFor = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

type Market = NonNullable<Parameters<typeof createHskTools>[0]["market"]>;

/** Like the calls of a real route: the sold calldata is fixed, so it gives what it gives whatever amount is asked for. */
function marketOf(options: { pick?: number; measure?: Market["measure"]; block?: () => Promise<bigint> } = {}): Market {
  const leg = { chainId: 8453, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: 5_000_000n, taker: SIM_TAKER };
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string, salt: number): RouteCandidate => ({ ...uniswapDirectRoute(leg, label, 500), data: `0x${salt.toString(16).padStart(8, "0")}`, label, vendor, name: vendor, to: getAddress(to), quotedOut: 1n });
  return {
    block: options.block ?? (async () => 1_000n),
    blockHash: async () => hashFor(options.pick ?? 2),
    balance: async () => ({ ok: true, balance: 10n ** 12n }),
    quote: async (_leg, prefix, only) => {
      const wanted = (only ?? ["LI.FI", "KyberSwap", "OpenOcean"]) as readonly string[];
      const all = [route(`${prefix}_lifi`, "LI.FI", LIFI, prefix === "seller" ? 1 : 11), route(`${prefix}_kyber`, "KyberSwap", KYBER, prefix === "seller" ? 2 : 12), route(`${prefix}_oo`, "OpenOcean", OO, prefix === "seller" ? 3 : 13)];
      return { candidates: all.filter((c) => wanted.includes(c.vendor)), failures: [] };
    },
    measure: options.measure ?? (async (_l, r) => ({ kind: "ok", out: OUTS[r.name]! * UNIT, sent: 5_000_000n, gasUsed: 1 })),
  };
}

function toolsOf(market: Market, options: { nowSec?: () => number; secrets?: string[] } = {}): HskTools {
  const now = options.nowSec ?? (() => 1_000);
  return createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: createSimulatedHspClient({ nowSec: now }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 600,
    state: createStateSigner(options.secrets ?? [SECRET], now),
    now: () => now() * 1000,
    market,
  });
}

type Answer = { ok: boolean; error?: string; card?: Record<string, any>; [key: string]: unknown };

class Talk {
  bag: StateBag = {};
  cid = "";
  private readonly tools: HskTools;
  constructor(tools: HskTools) {
    this.tools = tools;
  }
  async call(name: string, a: Record<string, unknown> = {}): Promise<Answer> {
    const answer = (await this.tools.run(name, { ...a, ...(this.cid ? { commitmentId: this.cid } : {}), state: this.bag })) as Answer;
    if (answer.ok && answer.state) Object.assign(this.bag, answer.state as StateBag);
    if (answer.ok && name === "seller_offers") this.cid = answer.commitmentId as string;
    return answer;
  }
  async offer() {
    const a = await this.call("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
    assert.equal(a.ok, true, JSON.stringify(a).slice(0, 200));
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

// ------------------------------------------------------------------ what the hash may not give away

test("the offer's hash cannot be matched to a public route: nobody learns the source or the output before paying", async () => {
  const talk = new Talk(toolsOf(marketOf()));
  const card = await talk.offer();
  assert.equal(card.seller.id, "cedar");
  // Everything a visitor sees, plus what anyone can build from the public pools and compute at block N.
  const leg = { chainId: 8453, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: 5_000_000n, taker: SIM_TAKER };
  const guesses: RouterPromise[] = [];
  for (const [label, fee, out] of [["seller_uni5", 500, OUTS[POOL]], ["seller_uni30", 3000, OUTS["Uniswap v3 0.3% pool"]], ["seller_uni100", 10000, OUTS["Uniswap v3 1% pool"]]] as const) {
    const r = uniswapDirectRoute(leg as never, label, fee);
    guesses.push({
      chainId: 8453n,
      sellToken: BASE_USDC.address,
      buyToken: BASE_WETH.address,
      sellAmount: 5_000_000n,
      blockNumber: 1_000n,
      promisedOut: out! * UNIT,
      toleranceBps: 10,
      expiresAt: BigInt(card.expiresAt),
      seller: getAddress(card.router.address),
      routeHash: routeHash({ to: r.to, data: r.data, value: 0n }),
    });
  }
  const matches = guesses.filter((g) => promiseHash(g) === card.promiseHash);
  assert.equal(matches.length, 0, "the hash shown before paying was rebuilt from public data");
  // The whole conversation so far (payment state included) has nothing that lets it be rebuilt either.
  await talk.call("hsp_pay");
  const again = new Talk(toolsOf(marketOf()));
  const second = await again.offer();
  assert.notEqual(second.promiseHash, card.promiseHash, "the same sale offered twice has a different hash");
});

test("the random tail changes nothing a route gives, and the buyer still runs exactly the sold calldata", async () => {
  const round = await sellerRound({ sellAmount: 5_000_000n, routerAddress: ZERO, ttlSeconds: 600 }, { rpc: { url: "https://x" }, ...marketOf({ pick: 0 }) });
  assert.ok(round.ok);
  for (const o of round.round.offers) {
    assert.equal(o.sold.data.length >= 2 + 2 * 32, true);
    // No two routes share a tail.
    assert.equal(new Set(o.candidates.map((c) => c.data.slice(-64))).size, o.candidates.length);
    // The promise names exactly the calldata that is committed.
    assert.equal(o.promise.routeHash, routeHash({ to: o.sold.to, data: o.sold.data, value: BigInt(o.sold.value) }));
  }
});

// ------------------------------------------------------------------ old signed state

/** The state a server of the first design signed for a buy verdict: no promise check in k or v. */
test("a verdict signed before the promise was checked does not settle", async () => {
  const signer = createStateSigner([SECRET], () => 1_000);
  const talk = new Talk(toolsOf(marketOf({ measure: async (_l, r) => ({ kind: "ok", out: (r.label === "sold" ? 29_000n : OUTS[r.name]!) * UNIT, sent: 5_000_000n, gasUsed: 1 }) })));
  const wallet = privateKeyToAccount(generatePrivateKey());
  await talk.offer();
  await talk.pay(wallet);
  const verdict = (await talk.call("verdict")).card!;
  assert.equal(verdict.verdict, "refund");
  const read = signer.read<Record<string, any>>("v", talk.bag.v);
  assert.ok(read.ok);
  // As an older server would have signed a buy for it: the marker is missing.
  const { promiseKept: _kept, iat: _iat, exp: _exp, ...old } = read.value as Record<string, any>;
  talk.bag.v = signer.sign("v", { ...old, draft: { ...old.draft, kind: "buy", kindCode: 0, sellerShareBps: 10000, sellerAmount: "100000", buyerAmount: "0" } }, 600);
  delete talk.bag.k;
  const sig = await wallet.signTypedData({ domain: verdict.typedData.domain, types: { Verdict: verdict.typedData.types.Verdict, TcaRecord: verdict.typedData.types.TcaRecord }, primaryType: "Verdict", message: verdict.typedData.message });
  const answer = await talk.call("settle_and_record", { verdictSig: sig });
  assert.deepEqual([answer.ok, answer.error], [false, "state_invalid"]);
});

test("verify_best_execution ignores a comparison from before the promise was checked and measures again", async () => {
  const signer = createStateSigner([SECRET], () => 1_000);
  const talk = new Talk(toolsOf(marketOf()));
  await talk.offer();
  await talk.pay();
  await talk.call("verify_best_execution");
  const read = signer.read<Record<string, any>>("k", talk.bag.k);
  assert.ok(read.ok);
  const { promise: _promise, ...check } = read.value.check;
  talk.bag.k = signer.sign("k", { cid: read.value.cid, promiseHash: read.value.promiseHash, check }, 600);
  const again = await talk.call("verify_best_execution");
  assert.equal(again.ok, true, JSON.stringify(again).slice(0, 200));
  assert.equal(again.card!.promise.kept, true);
  // But nothing is decided from it: a verdict still refuses the old comparison.
  talk.bag.k = signer.sign("k", { cid: read.value.cid, promiseHash: read.value.promiseHash, check }, 600);
  assert.equal((await talk.call("verdict")).error, "state_invalid");
});

// ------------------------------------------------------------------ promises the buyer must not take

async function commitmentWith(change: (c: Commitment, promise: RouterPromise) => void | Record<string, unknown>): Promise<{ commitment: Commitment; context: { routerAddress: `0x${string}`; nowSec: number } }> {
  const round = await sellerRound({ sellAmount: 5_000_000n, routerAddress: ZERO, ttlSeconds: 600 }, { rpc: { url: "https://x" }, ...marketOf({ pick: 2 }) });
  assert.ok(round.ok);
  const offer = round.round.offers.find((o) => o.sellerId === "cedar")!;
  const commitment = offerCommitment(offer, round.round);
  const promise = promiseFromJson(commitment.promise)!;
  change(commitment, promise);
  return { commitment, context: { routerAddress: ZERO, nowSec: round.round.createdAt } };
}

test("a promise with a tolerance over our own, or promising nothing, is refused", async () => {
  const base = await commitmentWith(() => {});
  assert.ok(readCommitment(base.commitment, base.context));
  assert.ok(PROMISE_TOLERANCE_MAX_BPS <= 10, "no wider than the sellers use");
  for (const toleranceBps of [PROMISE_TOLERANCE_MAX_BPS + 1, 10_000]) {
    const { commitment, context } = await commitmentWith((c) => {
      (c as any).promise = { ...c.promise, toleranceBps };
      (c as any).promiseHash = promiseHash(promiseFromJson((c as any).promise)!);
    });
    assert.equal(readCommitment(commitment, context), null, `tolerance ${toleranceBps}`);
  }
  const nothing = await commitmentWith((c) => {
    (c as any).promise = { ...c.promise, promisedOut: "0" };
    (c as any).promiseHash = promiseHash(promiseFromJson((c as any).promise)!);
  });
  assert.equal(readCommitment(nothing.commitment, nothing.context), null);
});

test("a promise of an old or a future block is not paid for", async () => {
  for (const [age, error] of [[0, null], [MAX_BLOCK_AGE, null], [MAX_BLOCK_AGE + 1, "promise_block_stale"], [-10, "promise_block_stale"]] as const) {
    let head = 1_000_000n;
    const talk = new Talk(toolsOf(marketOf({ block: async () => head })));
    await talk.offer();
    head = 1_000_000n + BigInt(age);
    const answer = await talk.call("hsp_pay");
    assert.equal(answer.error ?? null, error, `age ${age}: ${JSON.stringify(answer).slice(0, 160)}`);
  }
  // And when the head cannot be read, nothing is paid for.
  let readable = true;
  const unread = new Talk(toolsOf(marketOf({ block: async () => { if (!readable) throw new Error("rpc"); return 1_000_000n; } })));
  await unread.offer();
  readable = false;
  assert.equal((await unread.call("hsp_pay")).ok, false);
});

// ------------------------------------------------------------------ the buyer's own rows, and the amount

test("a buyer whose own quotes all reverted has no comparison, so there is no offer", async () => {
  const market = marketOf({ measure: async (_l, r) => (r.label.startsWith("buyer_") ? { kind: "reverted", cause: "execution", reason: "no", gasUsed: null } : { kind: "ok", out: OUTS[r.name]! * UNIT, sent: 5_000_000n, gasUsed: 1 }) });
  const answer = (await toolsOf(market).run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 })) as Answer;
  assert.deepEqual([answer.ok, answer.error], [false, "not_enough_candidates"]);
});

test("a promise of another amount than the calldata's is a refund, whichever way it is wrong", async () => {
  // Measured on Base (read only): calldata for 5 USDC in a promise for 10 gave half of the buyer's 10-USDC quotes,
  // worse by about 50 percent; in a promise for 2.5 it overspends and reverts. Both end as a refund here.
  const scale = async (promised: bigint, kind: "more" | "less") => {
    const round = await sellerRound({ sellAmount: 5_000_000n, routerAddress: ZERO, ttlSeconds: 600 }, { rpc: { url: "https://x" }, ...marketOf({ pick: 2 }) });
    assert.ok(round.ok);
    const offer = round.round.offers.find((o) => o.sellerId === "cedar")!;
    const commitment = offerCommitment({ ...offer, promise: { ...offer.promise, sellAmount: promised } }, round.round);
    // The sold calldata is for 5 USDC: it gives OUTS at 5, and the buyer's quotes scale with the amount asked for.
    const measure: Market["measure"] = async (leg, r) => {
      const ask = leg.sellAmount;
      if (r.label === "sold" && ask < 5_000_000n) return { kind: "reverted", cause: "overspent", reason: "spends more than the amount", gasUsed: null };
      const scaled = r.label === "sold" ? OUTS[r.name]! : (OUTS[r.name]! * ask) / 5_000_000n;
      return { kind: "ok", out: scaled * UNIT, sent: ask, gasUsed: 1 };
    };
    const deps = { rpc: { url: "https://x" }, ...marketOf({ pick: 2, measure }) };
    const quotesFor = async (amount: bigint) => {
      const sealed = await sealBuyerQuotes(await askBuyerQuotes(amount, deps), amount, round.round.blockNumber, deps);
      assert.ok(sealed.ok);
      return sealed.quotes;
    };
    // Quotes for the amount asked for say nothing about a promise of another one: not compared with them.
    assert.deepEqual(await buyerCheck(commitment, await quotesFor(5_000_000n), deps), { ok: false, error: "commitment_invalid" });
    const checked = await buyerCheck(commitment, await quotesFor(promised), deps);
    assert.ok(checked.ok, kind);
    assert.equal(verdictDraft(soldJudgement(checked.check), 100_000n).kind, "refund", kind);
    return checked.check;
  };
  const more = await scale(10_000_000n, "more");
  assert.equal(more.sold.verdict, "worse");
  const less = await scale(2_500_000n, "less");
  assert.equal(less.promise.kept, false);
  assert.equal(less.sold.verdict, "reverted");
});

test("a buyer quote that runs but gives nothing is not a check either", async () => {
  for (const given of [0n]) {
    const market = marketOf({ measure: async (_l, r) => ({ kind: "ok", out: r.label.startsWith("buyer_") ? given : OUTS[r.name]! * UNIT, sent: 5_000_000n, gasUsed: 1 }) });
    const answer = (await toolsOf(market).run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 })) as Answer;
    assert.deepEqual([answer.ok, answer.error], [false, "not_enough_candidates"]);
  }
  // One quote that gives something is enough; the others may give nothing.
  const mixed = marketOf({ measure: async (_l, r) => ({ kind: "ok", out: r.label === "buyer_kyber" ? OUTS.KyberSwap! * UNIT : r.label.startsWith("buyer_") ? 0n : OUTS[r.name]! * UNIT, sent: 5_000_000n, gasUsed: 1 }) });
  const talk = new Talk(toolsOf(mixed));
  await talk.offer();
  await talk.pay();
  assert.equal((await talk.call("verify_best_execution")).ok, true);
});

// ------------------------------------------------------------------ review notes on 8acb5f4

test("the model reads what is true: an offer shows hashes and terms, and the block's hash picks", () => {
  const offers = HSK_TOOLS.find((t) => t.function.name === "seller_offers")!.function.description;
  assert.doesNotMatch(offers, /promised output|by what they promise|signed promise/iu, "nothing before paying says the output, and the model picks nothing");
  assert.match(offers, /hash/iu);
  assert.match(offers, /block/iu);
  const verify = HSK_TOOLS.find((t) => t.function.name === "verify_best_execution")!.function.description;
  assert.match(verify, /paid|payment/iu, "only after paying");
  const next = HSK_TOOLS.find((t) => t.function.name === "next_seller")!.function.description;
  assert.match(next, /hash|same rule/iu);
  // No description names a seller's source: that is what paying opens.
  for (const t of HSK_TOOLS) assert.doesNotMatch(t.function.description, /li\.fi|openocean|uniswap|kyber/iu, t.function.name);
});

test("the next seller is asked anew when the promises are still good but their block is nearly too old to pay for", async () => {
  // A long lifetime (the setting allows up to an hour), so only the block's age can call for new offers.
  let head = 1_000_000n;
  let now = 1_000;
  const refund: Market["measure"] = async (_l, r) => ({ kind: "ok", out: (r.name === "KyberSwap" ? 40_000n : OUTS[r.name]!) * UNIT, sent: 5_000_000n, gasUsed: 1 });
  const market = marketOf({ measure: refund, block: async () => head });
  const tools = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: createSimulatedHspClient({ nowSec: () => now }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 3600,
    state: createStateSigner([SECRET], () => now),
    now: () => now * 1000,
    market,
  });
  const run = async (blocksLater: bigint) => {
    head = 1_000_000n;
    now = 1_000;
    const talk = new Talk(tools);
    await talk.offer();
    await talk.pay();
    await talk.call("verify_best_execution");
    head += blocksLater;
    now += Number(blocksLater) * 2;
    const answer = await talk.call("next_seller");
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 200));
    talk.cid = answer.commitmentId as string;
    talk.bag = { ...(answer.state as StateBag) };
    // Whatever was answered can be paid for at once, and the refunded seller is out.
    const paid = await talk.call("hsp_pay");
    assert.equal(paid.ok, true, `${blocksLater} blocks later: ${paid.error}`);
    assert.equal(answer.card!.past.length, 1);
    assert.equal(answer.card!.offers.filter((o: any) => o.status === "chosen" || o.status === "open").some((o: any) => o.sellerId === answer.card!.past[0].sellerId), false);
    return answer.card!;
  };
  const soon = await run(100n);
  assert.deepEqual([soon.renewed, soon.blockNumber], [false, "1000000"]);
  const late = await run(BigInt(MAX_BLOCK_AGE) - 10n);
  assert.deepEqual([late.renewed, late.blockNumber], [true, (1_000_000n + BigInt(MAX_BLOCK_AGE) - 10n).toString()]);
  const past = await run(BigInt(MAX_BLOCK_AGE) + 100n);
  assert.equal(past.renewed, true);
});

test("a sealed token cut short, or with its tag cut short, is refused and never throws", () => {
  const signer = createStateSigner([SECRET], () => 1_000);
  const token = signer.sign("c", { cid: "c_one" }, 600, "c_one");
  const [v, slot, payload] = token.split(".");
  const bytes = Buffer.from(payload!, "base64url");
  const macOf = (signed: string) => createHmac("sha256", SECRET).update(signed).digest("base64url");
  // Re-signed with the right mac, so only the seal itself can refuse it.
  const resigned = (b: Buffer) => {
    const signed = `${v}.${slot}.${b.toString("base64url")}`;
    return `${signed}.${macOf(signed)}`;
  };
  assert.equal(signer.read("c", resigned(bytes), "c_one").ok, true, "the mac is recomputed the way the server does");
  for (const cut of [1, 5, 12, 13, 16, 20, 27, 28, 29]) assert.deepEqual(signer.read("c", resigned(bytes.subarray(0, cut)), "c_one"), { ok: false, error: "state_invalid" }, `${cut} bytes`);
  const shortTag = Buffer.concat([bytes.subarray(0, 12), bytes.subarray(12, 24), bytes.subarray(28)]);
  assert.deepEqual(signer.read("c", resigned(shortTag), "c_one"), { ok: false, error: "state_invalid" });
});
