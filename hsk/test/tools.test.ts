/*
  The six tools and the payment card's actions, end to end, with nothing kept in server memory: every call can land
  on another server instance, and the flow lives in the signed state the caller carries (state.ts).
  The market is the recorded Base block (test/fixtures/recorded-block.json), or an offline market that measures
  differently on every call.
*/

import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSimulatedHspClient, orderIdForFlow, type FlowKnown, type HspClient, type HspFlow } from "../src/hsp.ts";
import { ESCROW_ABI } from "../src/escrow.ts";
import type { Fetch } from "../src/rpc.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools, HSK_TOOLS, type HskTools, type ToolAnswer } from "../src/tools.ts";
import { uniswapDirectRoute } from "../src/vendors.ts";
import { loadRecording, replayFetch } from "./replay.ts";

const recording = loadRecording();
const createdSec = recording.commitment.createdAt;
const createdMs = createdSec * 1000;
// Test-only state secrets: plain repeated letters, nothing random.
const SECRET = "s".repeat(40);
const OTHER_SECRET = "t".repeat(40);
const RECORD_ESCROW = getAddress("0x00000000000000000000000000000000000177e5");
const USDT_177 = getAddress("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029");
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");

/** HashKey Chain RPC stand-in: the record escrow is deployed there, and one contract wallet accepts one signature. */
const chain177: Fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body));
  const call = body.method === "eth_call" ? String(body.params[0].data) : "";
  let result: string | null = null;
  if (body.method === "eth_chainId") result = "0xb1";
  else if (body.method === "eth_getCode") result = "0x6080";
  else if (call === "0x313ce567") result = `0x${"6".padStart(64, "0")}`;
  else if (call.startsWith("0x1626ba7e")) result = call.includes("ab".repeat(200)) ? `0x1626ba7e${"0".repeat(56)}` : `0xffffffff${"0".repeat(56)}`;
  else if (body.method === "eth_call") result = `0x${"0".repeat(24)}${USDT_177.slice(2).toLowerCase()}`;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
};

type Options = { secret?: string | null; hsp?: HspClient; fetch?: Fetch; market?: Parameters<typeof createHskTools>[0]["market"]; nowSec?: number };

/** One server instance. Instances made with the same secret accept each other's state. */
function instance(options: Options = {}): HskTools {
  const now = options.nowSec ?? createdSec;
  const fetchImpl = options.fetch ?? replayFetch(recording).fetch;
  return createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: fetchImpl },
    hsp: options.hsp ?? createSimulatedHspClient({ nowSec: () => now }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: chain177 }, escrow: RECORD_ESCROW },
    ttlSeconds: 600,
    state: options.secret === null ? null : createStateSigner([options.secret ?? SECRET], () => now),
    now: () => now * 1000,
    market: options.market ?? {
      vendorOptions: { fetch: fetchImpl },
      // The swap card's own quote for the person's address is not in the recording.
      quoteOne: async (_vendor, leg) => ({ ...uniswapDirectRoute(leg, "swap", 500), vendor: "KyberSwap", name: "KyberSwap", to: KYBER }),
    },
  });
}

/** What the chat page does: keeps the state of one commitment and sends it with every call, to any instance. */
class Session {
  bag: StateBag = {};
  cid = "";
  private turn = 0;
  private readonly instances: readonly HskTools[];
  constructor(instances: readonly HskTools[]) {
    this.instances = instances;
  }
  async call(name: string, a: Record<string, unknown> = {}, on?: HskTools): Promise<ToolAnswer> {
    const t = on ?? this.instances[this.turn++ % this.instances.length]!;
    const answer = await t.run(name, { ...a, ...(this.cid ? { commitmentId: this.cid } : {}), state: this.bag });
    if (answer.ok && answer.state) Object.assign(this.bag, answer.state as StateBag);
    if (name === "seller_commitment" && answer.ok) this.cid = answer.commitmentId as string;
    return answer;
  }
}

function ok(answer: ToolAnswer): Record<string, any> {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as { card: Record<string, any> }).card;
}

function errorOf(answer: ToolAnswer): string | undefined {
  return answer.ok ? undefined : (answer.error as string);
}

/** Pays the simulated fee from `wallet` through the payment card's actions. */
async function pay(s: Session, wallet: PrivateKeyAccount) {
  const payment = ok(await s.call("hsp_pay"));
  const prepared = ok(await s.call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address }));
  const typed = prepared.typedData;
  const signature = await wallet.signTypedData({
    domain: typed.domain,
    types: { SimulatedHspPayment: typed.types.SimulatedHspPayment },
    primaryType: "SimulatedHspPayment",
    message: { ...typed.message, amount: BigInt(typed.message.amount) },
  });
  const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
  const finalized = ok(await s.call("hsp_finalize", { flowId: payment.flowId, signature, confirmed }));
  const submitted = ok(await s.call("hsp_submit", { flowId: payment.flowId, confirmed }));
  return { payment, prepared, finalized, submitted, confirmed };
}

async function signVerdict(wallet: PrivateKeyAccount, card: Record<string, any>): Promise<Hex> {
  const vt = card.typedData;
  return wallet.signTypedData({ domain: vt.domain, types: { Verdict: vt.types.Verdict, TcaRecord: vt.types.TcaRecord }, primaryType: "Verdict", message: vt.message });
}

test("tool list: six chat tools in the OpenAI function format, none taking state from the model", () => {
  assert.deepEqual(
    HSK_TOOLS.map((t) => t.function.name),
    ["seller_commitment", "hsp_pay", "verify_best_execution", "verdict", "settle_and_record", "swap_card"],
  );
  for (const t of HSK_TOOLS) {
    assert.equal(t.function.parameters.type, "object");
    assert.equal("state" in t.function.parameters.properties, false);
    assert.equal("commitment" in t.function.parameters.properties, false);
  }
});

test("partial scene end to end, every call on another server instance", async () => {
  const replay = replayFetch(recording);
  const s = new Session([instance({ fetch: replay.fetch }), instance({ fetch: replay.fetch }), instance({ fetch: replay.fetch })]);
  const wallet = privateKeyToAccount(generatePrivateKey());

  const card = ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "ETH", amount: "5", chainId: 8453, scene: "partial" }));
  assert.equal(card.blockNumber, "64143677");
  assert.equal(card.router.status, "simulated");
  assert.ok(s.bag.c, "the commitment comes back as state");

  // The verdict needs a payment first.
  assert.equal(errorOf(await s.call("verdict")), "state_missing");

  const { payment, submitted } = await pay(s, wallet);
  assert.equal(payment.kind, "hsp_payment");
  assert.equal(submitted.ready, true);
  // Paying again with the payment in the state reports that payment; it opens nothing.
  assert.equal(ok(await s.call("hsp_pay")).flowId, payment.flowId);

  const comparison = ok(await s.call("verify_best_execution"));
  assert.equal(comparison.sold.diffBps, -12);
  assert.equal(comparison.sold.judgedDiffBps, -12);
  assert.equal(comparison.fixedByVerdict, false);

  const verdict = ok(await s.call("verdict"));
  assert.equal(verdict.verdict, "partial");
  assert.equal(verdict.sellerShareBps, 7600);
  assert.equal(verdict.signer, wallet.address);
  // Asked again, on any instance: the same verdict, so a signature over it stays valid.
  assert.equal(ok(await s.call("verdict")).digest, verdict.digest);
  // And the comparison is now the verdict's own.
  const fixed = ok(await s.call("verify_best_execution"));
  assert.equal(fixed.fixedByVerdict, true);
  assert.deepEqual(fixed.tca, verdict.comparison.tca);

  const verdictSig = await signVerdict(wallet, verdict);
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal(errorOf(await s.call("settle_and_record", { verdictSig: await signVerdict(stranger, verdict) })), "bad_signature");
  const settled = ok(await s.call("settle_and_record", { verdictSig }));
  assert.equal(settled.settle.status, "simulated");
  assert.equal(settled.record.status, "ready");
  const decoded = decodeFunctionData({ abi: ESCROW_ABI, data: settled.record.tx.data as Hex });
  assert.equal(decoded.functionName, "record");
  const [onChain, onChainSig, network] = decoded.args as unknown as [Record<string, any>, Hex, string];
  assert.equal(onChainSig, verdictSig);
  assert.equal(network, "HSP QA simulated");
  assert.equal(onChain.buyer, wallet.address);
  assert.equal(onChain.sellerShareBps, 7600);

  const swap = ok(await s.call("swap_card", { account: wallet.address }));
  assert.equal(swap.which, "best_found");
  assert.equal(swap.simulation.status, "failed", "a wallet with no USDC cannot pass the simulation");
  assert.equal(replay.unmatched.filter((u) => !u.includes("eth_simulateV1")).length, 0, replay.unmatched.join("\n"));
});

test("state from another secret, altered state, a slot in the wrong place, or another commitment's state is refused", async () => {
  const s = new Session([instance()]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  const c = s.bag.c!;

  const foreign = instance({ secret: OTHER_SECRET });
  assert.equal(errorOf(await foreign.run("hsp_pay", { commitmentId: s.cid, state: { c } })), "state_invalid");

  const [v, slot, payload, mac] = c.split(".");
  const body = JSON.parse(inflateRawSync(Buffer.from(payload!, "base64url")).toString());
  body.commitment.promise.promisedOut = "1";
  const altered = [v, slot, deflateRawSync(Buffer.from(JSON.stringify(body))).toString("base64url"), mac].join(".");
  assert.equal(errorOf(await instance().run("hsp_pay", { commitmentId: s.cid, state: { c: altered } })), "state_invalid");
  assert.equal(errorOf(await instance().run("hsp_pay", { commitmentId: s.cid, state: { k: c } })), "state_missing");
  assert.equal(errorOf(await instance().run("hsp_pay", { commitmentId: s.cid, state: { c, p: c } })), "state_invalid");
  assert.equal(errorOf(await instance().run("hsp_pay", { commitmentId: `c_${"0".repeat(32)}`, state: { c } })), "state_invalid");
  assert.equal(errorOf(await instance().run("hsp_pay", { commitmentId: s.cid, state: "c" })), "state_invalid");

  // A payment state from one commitment does not open another commitment's steps.
  const t = instance();
  const other = new Session([t]);
  ok(await other.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene: "bad" }));
  ok(await s.call("hsp_pay"));
  assert.equal(errorOf(await t.run("hsp_status", { commitmentId: other.cid, flowId: "x", state: { c: other.bag.c, p: s.bag.p } })), "state_invalid");
});

test("state expires, and a server without a state secret does nothing", async () => {
  const s = new Session([instance()]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  ok(await s.call("hsp_pay"));
  const muchLater = instance({ nowSec: createdSec + 3 * 24 * 60 * 60 });
  assert.equal(errorOf(await muchLater.run("hsp_pay", { commitmentId: s.cid, state: s.bag })), "state_expired");
  const noSecret = instance({ secret: null });
  assert.equal(errorOf(await noSecret.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 })), "state_secret_missing");
  assert.equal(errorOf(await noSecret.run("hsp_pay", { commitmentId: s.cid, state: s.bag })), "state_secret_missing");
});

test("payment card actions: the payment must be the one in the state, and the first prepare fixes the wallet", async () => {
  const s = new Session([instance(), instance()]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  const payment = ok(await s.call("hsp_pay"));
  assert.equal(errorOf(await s.call("hsp_status", { flowId: "sim_another" })), "unknown_flow");
  // Without the payment state there is no permission to act on the payment.
  assert.equal(errorOf(await instance().run("hsp_status", { commitmentId: s.cid, flowId: payment.flowId, state: { c: s.bag.c } })), "state_missing");
  const wallet = privateKeyToAccount(generatePrivateKey());
  ok(await s.call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address }));
  const intruder = privateKeyToAccount(generatePrivateKey());
  assert.equal(errorOf(await s.call("hsp_prepare", { flowId: payment.flowId, payer: intruder.address })), "payer_mismatch");
});

test("the same commitment and payment give the same verdict on any instance, also when asked at once", async () => {
  const t = driftingInstance();
  const s = new Session([t]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  await pay(s, privateKeyToAccount(generatePrivateKey()));
  ok(await s.call("verify_best_execution"));
  const bag = { ...s.bag };
  // Three instances answer the same state at once: one verdict.
  const answers = await Promise.all([driftingInstance(), driftingInstance(), driftingInstance()].map((x) => x.run("verdict", { commitmentId: s.cid, state: bag })));
  assert.equal(new Set(answers.map((a) => ok(a).digest)).size, 1);
  // A fresh comparison is another k, and so another verdict; the verdict made from the first k is unchanged.
  const s2 = new Session([t]);
  s2.cid = s.cid;
  s2.bag = { c: bag.c, p: bag.p };
  ok(await s2.call("verify_best_execution"));
  assert.notEqual(ok(await s2.call("verdict")).digest, ok(answers[0]!).digest);
  assert.equal(ok(await t.run("verdict", { commitmentId: s.cid, state: bag })).digest, ok(answers[0]!).digest);
});

test("hsp_pay without the payment state opens another order (the documented gap); simulated, it is the same order", async () => {
  let orders = 0;
  const sim = createSimulatedHspClient({ nowSec: () => createdSec });
  const hsp: HspClient = { ...sim, createOrder: async (input) => (orders++, sim.createOrder(input)) };
  const s = new Session([instance({ hsp })]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  const first = ok(await s.call("hsp_pay"));
  ok(await s.call("hsp_pay"));
  assert.equal(orders, 1, "with p in the state no order is opened");
  const again = ok(await instance({ hsp }).run("hsp_pay", { commitmentId: s.cid, state: { c: s.bag.c } }));
  assert.equal(orders, 2);
  assert.equal(again.flowId, first.flowId, "the simulated flow id is derived from the commitment");
});

test("live HSP: only a commitment signed by this server is sent to the relay", async () => {
  let orders = 0;
  const sim = createSimulatedHspClient({ nowSec: () => createdSec });
  const live: HspClient = { ...sim, mode: "live", createOrder: async (input) => (orders++, sim.createOrder(input)) };
  const s = new Session([instance()]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  const forged = instance({ secret: OTHER_SECRET, hsp: live });
  assert.equal(errorOf(await forged.run("hsp_pay", { commitmentId: s.cid, state: { c: s.bag.c } })), "state_invalid");
  assert.equal(orders, 0);
  // Simulated payment state is not accepted by a live server either.
  ok(await s.call("hsp_pay"));
  assert.equal(errorOf(await instance({ hsp: live }).run("hsp_status", { commitmentId: s.cid, flowId: "x", state: s.bag })), "state_invalid");
});

test("a contract-wallet buyer's verdict signature is checked through ERC-1271", async () => {
  const contractWallet = getAddress("0x00000000000000000000000000000000000c0de1");
  const sim = createSimulatedHspClient({ nowSec: () => createdSec });
  const ready = (known: FlowKnown): HspFlow => ({
    flowId: known.flowId,
    orderId: orderIdForFlow(known.flowId),
    stage: "submitted",
    payTo: known.payTo,
    chainId: known.chainId,
    network: known.network,
    token: known.token,
    decimals: known.decimals,
    priceUsd: known.priceUsd,
    promiseHash: known.promiseHash,
    promiseSignature: null,
    routerAddress: known.routerAddress,
    payer: contractWallet,
    amountRaw: "100000",
    payment: { status: "payment-safe", attributionVerified: true, txHash: null, statusReason: null },
    registered: true,
    pendingLabel: null,
    pollingStopped: false,
  });
  const hsp: HspClient = { ...sim, status: async (known) => ({ ok: true, value: { flow: ready(known), known: { ...known, payer: contractWallet, amountRaw: "100000" } } }) };
  const s = new Session([instance({ hsp })]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  ok(await s.call("hsp_pay"));
  ok(await s.call("verdict"));
  const settled = ok(await s.call("settle_and_record", { verdictSig: `0x${"ab".repeat(200)}` }));
  assert.deepEqual(settled.signer, { address: contractWallet, verified: true, kind: "contract" });
  assert.equal(errorOf(await s.call("settle_and_record", { verdictSig: `0x${"cd".repeat(200)}` })), "bad_signature");
});

test("payment card actions say when the payment is simulated", async () => {
  const s = new Session([instance()]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  const { payment, prepared, finalized, submitted } = await pay(s, privateKeyToAccount(generatePrivateKey()));
  for (const card of [payment, prepared, finalized, submitted, ok(await s.call("hsp_status", { flowId: payment.flowId }))]) {
    assert.equal(card.simulated, true, card.kind);
    assert.equal(card.mode.hsp, "simulated", card.kind);
    assert.ok(card.badges.includes("HSP QA not allowed yet · simulated"), card.kind);
  }
});

test("bad input is refused with our sentence", async () => {
  const t = instance();
  assert.equal(errorOf(await t.run("seller_commitment", { sellToken: "WETH", buyToken: "USDC", amount: "5", chainId: 8453 })), "unsupported_pair");
  assert.equal(errorOf(await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "1000", chainId: 8453 })), "amount_out_of_range");
  assert.equal(errorOf(await t.run("nope", {})), "unknown_tool");
  assert.equal(errorOf(await t.run("hsp_pay", { commitmentId: "../etc" })), "invalid_arguments");
});

/** An offline market that measures differently on every call, so two comparisons never agree. */
function driftingInstance(): HskTools {
  let calls = 0;
  const leg = {
    chainId: 8453,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    taker: getAddress("0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A"),
  };
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string) => ({ ...uniswapDirectRoute(leg, label, 500), label, vendor, name: vendor, to: getAddress(to), quotedOut: 1n });
  return instance({
    fetch: async () => {
      throw new Error("offline");
    },
    market: {
      block: async () => 100n,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_leg, prefix) => ({
        candidates: [
          route(`${prefix}_lifi`, "LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"),
          route(`${prefix}_kyber`, "KyberSwap", KYBER),
          route(`${prefix}_oo`, "OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"),
        ],
        failures: [],
      }),
      measure: async (_leg, r) => {
        calls += 1;
        return { kind: "ok", out: 3_000_000_000_000_000n - BigInt(r.label.length) * 1_000_000_000_000n + BigInt(calls), sent: 5_000_000n, gasUsed: 100_000 };
      },
    },
  });
}

/**
  A market where the seller's routes and the buyer's fresh quotes measure differently at the same block, as in
  production: the buyer's quotes come seconds later, built on newer pool state, and can beat every route the seller
  measured. `freshEdgeBps` is how much better each buyer quote is than the seller's route from the same vendor.
*/
function freshQuoteInstance(freshEdgeBps: bigint): HskTools {
  const leg = {
    chainId: 8453,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    taker: getAddress("0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A"),
  };
  const UNIT = 1_000_000_000_000n;
  // What each route gives at block N (in 1e-6 WETH): KyberSwap is the seller's best.
  const committed: Record<string, bigint> = { "LI.FI": 2990n, KyberSwap: 3000n, OpenOcean: 2985n, "Uniswap v3 0.05% pool": 2995n, "Uniswap v3 0.3% pool": 2970n, "Uniswap v3 1% pool": 2940n };
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string, salt: number) => ({
    ...uniswapDirectRoute(leg, label, 500),
    data: `0x${salt.toString(16).padStart(8, "0")}` as Hex,
    label,
    vendor,
    name: vendor,
    to: getAddress(to),
    quotedOut: 1n,
  });
  return instance({
    fetch: async () => {
      throw new Error("offline");
    },
    market: {
      block: async () => 100n,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_leg, prefix) => ({
        candidates: [
          route(`${prefix}_lifi`, "LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", prefix === "seller" ? 1 : 11),
          route(`${prefix}_kyber`, "KyberSwap", KYBER, prefix === "seller" ? 2 : 12),
          route(`${prefix}_oo`, "OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64", prefix === "seller" ? 3 : 13),
        ],
        failures: [],
      }),
      measure: async (_leg, r) => {
        const base = committed[r.name]! * UNIT;
        const fresh = r.label.startsWith("buyer_");
        const out = fresh ? base + (base * freshEdgeBps) / 10_000n : base;
        return { kind: "ok", out, sent: 5_000_000n, gasUsed: 100_000 };
      },
    },
  });
}

async function verdictFor(t: HskTools, scene: "good" | "partial" | "bad") {
  const s = new Session([t]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene }));
  await pay(s, privateKeyToAccount(generatePrivateKey()));
  return ok(await s.call("verdict"));
}

test("an honest sale stays a buy when the buyer's fresh quotes beat it by a few bps at the same block", async () => {
  // Production, 2026-11-30: the good scene came out partial twice, because quotes fetched seconds later beat it.
  const verdict = await verdictFor(freshQuoteInstance(5n), "good");
  assert.equal(verdict.verdict, "buy", verdict.reason);
});

test("a fresh quote far better than every route the seller measured still costs the seller", async () => {
  // 15 bps better: 10 bps are allowed for freshness, the rest counts against the seller.
  const verdict = await verdictFor(freshQuoteInstance(15n), "good");
  assert.equal(verdict.verdict, "partial", verdict.reason);
  assert.equal(verdict.sellerShareBps, 10_000 - 5 * 200);
});

test("bad and partial sales are judged against the seller's own routes, whatever the fresh quotes do", async () => {
  for (const edge of [0n, 5n]) {
    const bad = await verdictFor(freshQuoteInstance(edge), "bad");
    assert.equal(bad.verdict, "refund", `edge ${edge}: ${bad.reason}`);
    // The partial seller sells the 0.05% pool, 17 bps under its best (KyberSwap).
    const partial = await verdictFor(freshQuoteInstance(edge), "partial");
    assert.equal(partial.verdict, "partial", `edge ${edge}: ${partial.reason}`);
    assert.equal(partial.sellerShareBps, 10_000 - 17 * 200, `edge ${edge}`);
  }
});

test("a commitment with long calldata stays under the state limit, keeping the sold and the best route", async () => {
  const leg = {
    chainId: 8453,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    taker: getAddress("0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A"),
  };
  // 9 KB of calldata that does not compress, per vendor route.
  const bulky = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string) => ({
    ...uniswapDirectRoute(leg, label, 500),
    data: `0x${randomBytes(9 * 1024).toString("hex")}` as Hex,
    label,
    vendor,
    name: vendor,
    to: getAddress(to),
    quotedOut: 1n,
  });
  const outs: Record<string, bigint> = { "LI.FI": 2990n, KyberSwap: 3000n, OpenOcean: 2985n };
  const t = instance({
    fetch: async () => {
      throw new Error("offline");
    },
    market: {
      block: async () => 100n,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_leg, prefix) => ({
        candidates: [
          bulky(`${prefix}_lifi`, "LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"),
          bulky(`${prefix}_kyber`, "KyberSwap", KYBER),
          bulky(`${prefix}_oo`, "OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"),
        ],
        failures: [],
      }),
      measure: async (_leg, r) => ({ kind: "ok", out: (outs[r.vendor] ?? 2900n) * 1_000_000_000_000n, sent: 5_000_000n, gasUsed: 1 }),
    },
  });
  const s = new Session([t]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene: "bad" }));
  assert.ok(s.bag.c!.length <= 40 * 1024, `c is ${s.bag.c!.length} characters`);
  const [, , payload] = s.bag.c!.split(".");
  const committed = JSON.parse(inflateRawSync(Buffer.from(payload!, "base64url")).toString()).commitment;
  const hashes = committed.candidates.map((c: { routeHash: string }) => c.routeHash);
  assert.ok(hashes.includes(committed.sold.routeHash), "the sold route stays");
  assert.equal(committed.candidates[0].vendor, "KyberSwap", "the seller's best stays");
  assert.ok(committed.candidates.length < 6, "some routes were left out");
  // The comparison still runs against what was kept.
  assert.equal(ok(await s.call("verify_best_execution")).rows[0].sold, true);
});

test("no comparison when none of the buyer's own quotes could be measured", async () => {
  // Review note 1 (cac5d4e): with every buyer quote unsimulable, the sold route was compared only with the seller's
  // own routes and could come out best. The buyer's independent check must have at least one measured route.
  const leg = {
    chainId: 8453,
    sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    buyToken: getAddress("0x4200000000000000000000000000000000000006"),
    sellAmount: 5_000_000n,
    taker: getAddress("0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A"),
  };
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string) => ({ ...uniswapDirectRoute(leg, label, 500), label, vendor, name: vendor, to: getAddress(to), quotedOut: 1n });
  const t = instance({
    fetch: async () => {
      throw new Error("offline");
    },
    market: {
      block: async () => 100n,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_leg, prefix) => ({
        candidates: [
          route(`${prefix}_lifi`, "LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"),
          route(`${prefix}_kyber`, "KyberSwap", KYBER),
          route(`${prefix}_oo`, "OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"),
        ],
        failures: [],
      }),
      measure: async (_leg, r) =>
        r.label.startsWith("buyer_")
          ? { kind: "unavailable", blockUnavailable: false, reason: "node busy" }
          : { kind: "ok", out: 3_000_000_000_000_000n - BigInt(r.label.length), sent: 5_000_000n, gasUsed: 1 },
    },
  });
  const s = new Session([t]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  assert.equal(errorOf(await s.call("verify_best_execution")), "not_enough_candidates");
});

test("comparison card rows say where each route came from", async () => {
  const s = new Session([freshQuoteInstance(0n)]);
  ok(await s.call("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }));
  const card = ok(await s.call("verify_best_execution"));
  assert.deepEqual(new Set(card.rows.map((r: { source: string }) => r.source)), new Set(["sold", "seller", "buyer"]));
});
