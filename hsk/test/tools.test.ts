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
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";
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

/** The hash of block N whose value modulo 3 is `pick`: 0 Alder (LI.FI), 1 Birch (OpenOcean), 2 Cedar (Uniswap v3). */
const hashFor = (pick: number): Hex => `0x${pick.toString(16).padStart(64, "0")}`;

type Market = NonNullable<Parameters<typeof createHskTools>[0]["market"]>;
type Options = { secrets?: string[] | null; hsp?: HspClient; fetch?: Fetch; market?: Market; nowSec?: number; pick?: number };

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
    state: options.secrets === null ? null : createStateSigner(options.secrets ?? [SECRET], () => now),
    now: () => now * 1000,
    market: {
      blockHash: async () => hashFor(options.pick ?? 0),
      ...(options.market ?? {
        vendorOptions: { fetch: fetchImpl },
        // The swap card's own quote for the person's address is not in the recording.
        quoteOne: async (_vendor, leg) => ({ ...uniswapDirectRoute(leg, "swap", 500), vendor: "KyberSwap" as const, name: "KyberSwap", to: KYBER }),
      }),
    },
  });
}

const OFFER = { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 };
const LIFI = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
const OPEN_OCEAN = "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64";
const POOLS = ["Uniswap v3 0.05% pool", "Uniswap v3 0.3% pool", "Uniswap v3 1% pool"] as const;

/**
  An offline market. `outs` is what each route gives at block N (by name, in 1e-5 WETH... any unit); the buyer's own
  quotes give `edgeBps` more than the same vendor's route, as quotes fetched seconds later do. `sold` (if set) changes
  what the sold route gives when the buyer runs it again.
*/
function offline(outs: Record<string, bigint>, options: { edgeBps?: bigint; sold?: (out: bigint) => bigint | null; quoteFails?: readonly string[] } = {}): Market {
  const leg = { chainId: 8453, sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), buyToken: getAddress("0x4200000000000000000000000000000000000006"), sellAmount: 5_000_000n, taker: KYBER };
  const UNIT = 100_000_000_000n;
  const route = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string, salt: number): RouteCandidate => ({
    ...uniswapDirectRoute(leg, label, 500),
    data: `0x${salt.toString(16).padStart(8, "0")}`,
    label,
    vendor,
    name: vendor,
    to: getAddress(to),
    quotedOut: 1n,
  });
  return {
    block: async () => 100n,
    balance: async () => ({ ok: true, balance: 10n ** 12n }),
    quote: async (_leg, prefix, only) => {
      const wanted = only ?? ["LI.FI", "KyberSwap", "OpenOcean"];
      const all = [route(`${prefix}_lifi`, "LI.FI", LIFI, prefix === "seller" ? 1 : 11), route(`${prefix}_kyber`, "KyberSwap", KYBER, prefix === "seller" ? 2 : 12), route(`${prefix}_oo`, "OpenOcean", OPEN_OCEAN, prefix === "seller" ? 3 : 13)];
      const kept = all.filter((c) => (wanted as readonly string[]).includes(c.vendor) && !(prefix === "seller" && options.quoteFails?.includes(c.vendor)));
      return { candidates: kept, failures: [] };
    },
    measure: async (_leg, r) => {
      const base = outs[r.name]! * UNIT;
      const fresh = r.label.startsWith("buyer_");
      const out = fresh ? base + (base * (options.edgeBps ?? 0n)) / 10_000n : base;
      const given = r.label === "sold" ? (options.sold ?? ((x) => x))(out) : out;
      return given === null ? { kind: "reverted", cause: "execution", reason: "execution reverted", gasUsed: null } : { kind: "ok", out: given, sent: 5_000_000n, gasUsed: 100_000 };
    },
  };
}
/** Values near each other: LI.FI, OpenOcean and the pools, with KyberSwap as a market the sellers do not use. */
const OUTS = { "LI.FI": 30_000n, KyberSwap: 30_010n, OpenOcean: 29_990n, [POOLS[0]]: 29_995n, [POOLS[1]]: 29_700n, [POOLS[2]]: 29_400n };

/** What the chat page does: keeps the state of one commitment and sends it with every call, to any instance. */
class Session {
  bag: StateBag = {};
  cid = "";
  readonly earlier = new Map<string, StateBag>();
  private turn = 0;
  private readonly instances: readonly HskTools[];
  constructor(instances: readonly HskTools[]) {
    this.instances = instances;
  }
  async call(name: string, a: Record<string, unknown> = {}, on?: HskTools): Promise<ToolAnswer> {
    const t = on ?? this.instances[this.turn++ % this.instances.length]!;
    const answer = await t.run(name, { ...a, ...(this.cid ? { commitmentId: this.cid } : {}), state: this.bag });
    const before = { ...this.bag };
    if (answer.ok && answer.state) Object.assign(this.bag, answer.state as StateBag);
    if (answer.ok && name === "seller_offers") this.cid = answer.commitmentId as string;
    if (answer.ok && name === "next_seller") {
      // The next sale starts from its own c; the refunded one's state stays under its commitment id.
      this.earlier.set(this.cid, before);
      this.cid = answer.commitmentId as string;
      this.bag = { ...(answer.state as StateBag) };
    }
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

test("tool list: seven chat tools in the OpenAI function format, none taking state from the model", () => {
  assert.deepEqual(
    HSK_TOOLS.map((t) => t.function.name),
    ["seller_offers", "hsp_pay", "verify_best_execution", "verdict", "next_seller", "settle_and_record", "swap_card"],
  );
  for (const t of HSK_TOOLS) {
    assert.equal(t.function.parameters.type, "object");
    assert.equal("state" in t.function.parameters.properties, false);
    assert.equal("commitment" in t.function.parameters.properties, false);
  }
});

/** Offers one seller's sale and takes it through paying. */
async function offer(s: Session, extra: Record<string, unknown> = {}) {
  return ok(await s.call("seller_offers", { ...OFFER, ...extra }));
}

async function buy(s: Session, wallet = privateKeyToAccount(generatePrivateKey())) {
  await offer(s);
  await pay(s, wallet);
  return wallet;
}

// LI.FI (Alder) 19 bps under the best (KyberSwap, which no seller uses): judged 9 bps short after the freshness
// allowance, within the promised 10: a partial.
const PARTIAL = { ...OUTS, KyberSwap: 30_060n, "LI.FI": 30_003n };

test("a partial sale end to end, every call on another server instance", async () => {
  const market = offline(PARTIAL);
  const s = new Session([instance({ market }), instance({ market }), instance({ market })]);
  const wallet = privateKeyToAccount(generatePrivateKey());

  const card = await offer(s);
  assert.equal(card.blockNumber, "100");
  assert.equal(card.router.status, "simulated");
  assert.ok(s.bag.c, "the commitment comes back as state");

  // The verdict needs a payment first, and so does the comparison: the route is what the fee pays for.
  assert.equal(errorOf(await s.call("verdict")), "state_missing");
  assert.equal(errorOf(await s.call("verify_best_execution")), "state_missing");

  const { payment, submitted } = await pay(s, wallet);
  assert.equal(payment.kind, "hsp_payment");
  assert.equal(submitted.ready, true);
  // Paying again with the payment in the state reports that payment; it opens nothing.
  assert.equal(ok(await s.call("hsp_pay")).flowId, payment.flowId);

  const comparison = ok(await s.call("verify_best_execution"));
  assert.equal(comparison.sold.diffBps, -19);
  assert.equal(comparison.sold.judgedDiffBps, -9);
  assert.equal(comparison.promise.kept, true);
  assert.equal(comparison.seller.source, "LI.FI", "the source is shown after paying");
  assert.equal(comparison.fixedByVerdict, false);

  const verdict = ok(await s.call("verdict"));
  assert.equal(verdict.verdict, "partial", verdict.reason);
  assert.equal(verdict.sellerShareBps, 8200);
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
  assert.equal(onChain.sellerShareBps, 8200);

  const swap = ok(await s.call("swap_card", { account: wallet.address }));
  assert.equal(swap.which, "best_found");
});

test("state from another secret, altered state, a slot in the wrong place, or another commitment's state is refused", async () => {
  const market = offline(OUTS);
  const s = new Session([instance({ market })]);
  await offer(s);
  const c = s.bag.c!;

  const foreign = instance({ secrets: [OTHER_SECRET], market });
  assert.equal(errorOf(await foreign.run("hsp_pay", { commitmentId: s.cid, state: { c } })), "state_invalid");

  const [v, slot, payload, mac] = c.split(".");
  const flipped = `${payload!.slice(0, 20)}${payload![20] === "A" ? "B" : "A"}${payload!.slice(21)}`;
  const altered = [v, slot, flipped, mac].join(".");
  assert.equal(errorOf(await instance({ market }).run("hsp_pay", { commitmentId: s.cid, state: { c: altered } })), "state_invalid");
  assert.equal(errorOf(await instance({ market }).run("hsp_pay", { commitmentId: s.cid, state: { k: c } })), "state_missing");
  assert.equal(errorOf(await instance({ market }).run("hsp_pay", { commitmentId: s.cid, state: { c, p: c } })), "state_invalid");
  assert.equal(errorOf(await instance({ market }).run("hsp_pay", { commitmentId: `c_${"0".repeat(32)}`, state: { c } })), "state_invalid");
  assert.equal(errorOf(await instance({ market }).run("hsp_pay", { commitmentId: s.cid, state: "c" })), "state_invalid");

  // A payment state from one commitment does not open another commitment's steps.
  const t = instance({ market });
  const other = new Session([t]);
  await offer(other);
  ok(await s.call("hsp_pay"));
  assert.equal(errorOf(await t.run("hsp_status", { commitmentId: other.cid, flowId: "x", state: { c: other.bag.c, p: s.bag.p } })), "state_invalid");
});

test("a commitment from before there were rounds is refused; a server without a state secret does nothing", async () => {
  const market = offline(OUTS);
  const signer = createStateSigner([SECRET], () => createdSec);
  const s = new Session([instance({ market })]);
  await offer(s);
  // The same server's own older token: no round, and unsealed.
  const old = signer.sign("c", { cid: s.cid, commitment: { id: s.cid, sellerId: "alder" } }, 600);
  assert.equal(errorOf(await instance({ market }).run("hsp_pay", { commitmentId: s.cid, state: { c: old } })), "state_invalid");
  const noSecret = instance({ secrets: null, market });
  assert.equal(errorOf(await noSecret.run("seller_offers", OFFER)), "state_secret_missing");
  assert.equal(errorOf(await noSecret.run("hsp_pay", { commitmentId: s.cid, state: s.bag })), "state_secret_missing");
  const muchLater = instance({ nowSec: createdSec + 3 * 24 * 60 * 60, market });
  assert.equal(errorOf(await muchLater.run("hsp_pay", { commitmentId: s.cid, state: s.bag })), "state_expired");
});

test("payment card actions: the payment must be the one in the state, and the first prepare fixes the wallet", async () => {
  const market = offline(OUTS);
  const s = new Session([instance({ market }), instance({ market })]);
  await offer(s);
  const payment = ok(await s.call("hsp_pay"));
  assert.equal(errorOf(await s.call("hsp_status", { flowId: "sim_another" })), "unknown_flow");
  // Without the payment state there is no permission to act on the payment.
  assert.equal(errorOf(await instance({ market }).run("hsp_status", { commitmentId: s.cid, flowId: payment.flowId, state: { c: s.bag.c } })), "state_missing");
  const wallet = privateKeyToAccount(generatePrivateKey());
  ok(await s.call("hsp_prepare", { flowId: payment.flowId, payer: wallet.address }));
  const intruder = privateKeyToAccount(generatePrivateKey());
  assert.equal(errorOf(await s.call("hsp_prepare", { flowId: payment.flowId, payer: intruder.address })), "payer_mismatch");
});

test("the same commitment and payment give the same verdict on any instance, also when asked at once", async () => {
  const t = driftingInstance();
  const s = new Session([t]);
  ok(await s.call("seller_offers", OFFER));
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
  const s = new Session([instance({ hsp, market: offline(OUTS) })]);
  await offer(s);
  const first = ok(await s.call("hsp_pay"));
  ok(await s.call("hsp_pay"));
  assert.equal(orders, 1, "with p in the state no order is opened");
  const again = ok(await instance({ hsp, market: offline(OUTS) }).run("hsp_pay", { commitmentId: s.cid, state: { c: s.bag.c } }));
  assert.equal(orders, 2);
  assert.equal(again.flowId, first.flowId, "the simulated flow id is derived from the commitment");
});

test("live HSP: only a commitment signed by this server is sent to the relay", async () => {
  let orders = 0;
  const sim = createSimulatedHspClient({ nowSec: () => createdSec });
  const live: HspClient = { ...sim, mode: "live", createOrder: async (input) => (orders++, sim.createOrder(input)) };
  const s = new Session([instance({ market: offline(OUTS) })]);
  await offer(s);
  const forged = instance({ secrets: [OTHER_SECRET], hsp: live, market: offline(OUTS) });
  assert.equal(errorOf(await forged.run("hsp_pay", { commitmentId: s.cid, state: { c: s.bag.c } })), "state_invalid");
  assert.equal(orders, 0);
  // Simulated payment state is not accepted by a live server either.
  ok(await s.call("hsp_pay"));
  assert.equal(errorOf(await instance({ hsp: live, market: offline(OUTS) }).run("hsp_status", { commitmentId: s.cid, flowId: "x", state: s.bag })), "state_invalid");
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
  const s = new Session([instance({ hsp, market: offline(OUTS) })]);
  await offer(s);
  ok(await s.call("hsp_pay"));
  ok(await s.call("verdict"));
  const settled = ok(await s.call("settle_and_record", { verdictSig: `0x${"ab".repeat(200)}` }));
  assert.deepEqual(settled.signer, { address: contractWallet, verified: true, kind: "contract" });
  assert.equal(errorOf(await s.call("settle_and_record", { verdictSig: `0x${"cd".repeat(200)}` })), "bad_signature");
});

test("payment card actions say when the payment is simulated", async () => {
  const s = new Session([instance({ market: offline(OUTS) })]);
  await offer(s);
  const { payment, prepared, finalized, submitted } = await pay(s, privateKeyToAccount(generatePrivateKey()));
  for (const card of [payment, prepared, finalized, submitted, ok(await s.call("hsp_status", { flowId: payment.flowId }))]) {
    assert.equal(card.simulated, true, card.kind);
    assert.equal(card.mode.hsp, "simulated", card.kind);
    assert.ok(card.badges.includes("HSP QA not allowed yet · simulated"), card.kind);
  }
});

test("bad input is refused with our sentence, and only WETH can be bought", async () => {
  const t = instance({ market: offline(OUTS) });
  assert.equal(errorOf(await t.run("seller_offers", { ...OFFER, sellToken: "DAI" })), "unsupported_pair");
  assert.equal(errorOf(await t.run("seller_offers", { ...OFFER, chainId: 1 })), "unsupported_pair");
  assert.equal(errorOf(await t.run("seller_offers", { ...OFFER, amount: "1000" })), "amount_out_of_range");
  assert.equal(errorOf(await t.run("seller_offers", { ...OFFER, amount: "0" })), "amount_out_of_range");
  // Another asset is never quietly turned into WETH: native ETH, its zero address, or any other token.
  for (const buyToken of ["ETH", "eth", "Ether", "DAI", "0x0000000000000000000000000000000000000000", "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", "", 5, null, undefined]) {
    const answer = await t.run("seller_offers", { ...OFFER, buyToken });
    assert.equal(errorOf(answer), "invalid_arguments", String(buyToken));
    assert.match((answer as { message: string }).message, /WETH/, String(buyToken));
  }
  for (const buyToken of ["WETH", "weth", " WETH ", "0x4200000000000000000000000000000000000006"]) ok(await t.run("seller_offers", { ...OFFER, buyToken }));
  // Nothing in the request changes a seller or the pick: `scene`, `seller`, `pick`... are refused, not ignored.
  for (const extra of [{ scene: "bad" }, { seller: "alder" }, { pick: 1 }, { toleranceBps: 0 }, { offers: [] }, { blockHash: hashFor(0) }]) {
    assert.equal(errorOf(await t.run("seller_offers", { ...OFFER, ...extra })), "invalid_arguments", JSON.stringify(extra));
  }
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



// What the verdict is, at every distance of the sold route (LI.FI, Alder) from the best market route (KyberSwap).
test("the judged shortfall: freshness allowance, noise band, partial and refund, on sellers' routes as they are", async () => {
  const best = 30_000n;
  for (const [diff, kind, share] of [
    [0, "buy", 10_000],
    [11, "buy", 10_000], // judged 1 bps, the noise band
    [15, "partial", 9_000], // judged 5 bps
    [20, "partial", 8_000], // judged 10 bps
    [25, "refund", 0],
    [60, "refund", 0],
  ] as const) {
    const outs = { ...OUTS, KyberSwap: best, "LI.FI": (best * BigInt(10_000 - diff)) / 10_000n };
    const s = new Session([instance({ market: offline(outs) })]);
    await buy(s);
    const verdict = ok(await s.call("verdict"));
    assert.deepEqual([verdict.verdict, verdict.sellerShareBps], [kind, share], `${diff} bps: ${verdict.reason}`);
    assert.equal(verdict.promiseKept, true, "an honest seller keeps its promise exactly, however it ranks");
  }
});

test("fresh quotes fetched after block N count against the seller only beyond the allowance", async () => {
  // Every route gives the same at block N; the buyer's own quotes are 5 bps (inside the allowance) or 15 bps better.
  for (const [edgeBps, kind] of [
    [5n, "buy"],
    [15n, "partial"],
    [25n, "refund"],
  ] as const) {
    const flat = Object.fromEntries(Object.keys(OUTS).map((name) => [name, 30_000n]));
    const s = new Session([instance({ market: offline(flat, { edgeBps }) })]);
    await buy(s);
    const verdict = ok(await s.call("verdict"));
    assert.equal(verdict.verdict, kind, `edge ${edgeBps}: ${verdict.reason}`);
  }
});

test("the sale's comparison is the buyer's: it needs at least one of the buyer's own quotes, and names every row's source", async () => {
  // Cedar (Uniswap v3): its other pools are the seller's own rows.
  const s = new Session([instance({ market: offline(OUTS), pick: 2 })]);
  await buy(s);
  const card = ok(await s.call("verify_best_execution"));
  assert.deepEqual(new Set(card.rows.map((r: { source: string }) => r.source)), new Set(["sold", "seller", "buyer"]));
  assert.equal(card.seller.source, "Uniswap v3");

  const alone = offline(OUTS);
  const unmeasurable: Market = { ...alone, measure: async (leg, r, b) => (r.label.startsWith("buyer_") ? { kind: "unavailable", blockUnavailable: false, reason: "node busy" } : alone.measure!(leg, r, b)) };
  const without = new Session([instance({ market: unmeasurable })]);
  await buy(without);
  assert.equal(errorOf(await without.call("verify_best_execution")), "not_enough_candidates");
});

test("a commitment with long calldata stays under the state limit, keeping what is sold", async () => {
  const bulky = offline(OUTS);
  const quote = bulky.quote!;
  const market: Market = {
    ...bulky,
    // 4 LI.FI routes of 9 KB of calldata that does not compress, and as many for OpenOcean: far past 40 KB.
    quote: async (leg, prefix, only) => {
      const got = await quote(leg, prefix, only);
      const heavy = prefix === "seller" ? got.candidates.flatMap((c) => [0, 1, 2, 3].map((i) => ({ ...c, label: `${c.label}_${i}`, data: `0x${randomBytes(9 * 1024).toString("hex")}` as Hex }))) : got.candidates;
      return { ...got, candidates: heavy };
    },
  };
  const s = new Session([instance({ market })]);
  await offer(s);
  assert.ok(s.bag.c!.length <= 40 * 1024, `c is ${s.bag.c!.length} characters`);
  // The comparison still runs on what was kept, and the sale is the one offered.
  const wallet = privateKeyToAccount(generatePrivateKey());
  await pay(s, wallet);
  assert.equal(ok(await s.call("verify_best_execution")).rows[0].sold, true);
});
