/*
  What the chain says about the contracts and about a settlement, as against what could not be read: a chain that does
  not answer is never "not deployed", and a settlement transaction counts only by the settlement network's own receipt.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkSettlement, ESCROW_ABI, readDeployment, SETTLEMENT_REASONS } from "../src/escrow.ts";
import { createSimulatedHspClient, orderIdForFlow, type FlowKnown, type HspClient, type HspFlow, type HspRegister } from "../src/hsp.ts";
import type { Fetch } from "../src/rpc.ts";
import { createStateSigner, type StateBag } from "../src/state.ts";
import { createHskTools, type HskTools, type HskToolsConfig, type ToolAnswer } from "../src/tools.ts";
import { uniswapDirectRoute, type RouteCandidate } from "../src/vendors.ts";
import type { VerdictMessageJson } from "../src/verdict.ts";

const NOW = 1_796_019_200;
const SEPOLIA = 11155111;
const ESCROW = getAddress("0x00000000000000000000000000000000000000e5");
const OTHER = getAddress("0x00000000000000000000000000000000000000e6");
const RECORD_ESCROW = getAddress("0x00000000000000000000000000000000000177e5");
const USDC = getAddress("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");
const SELLER = getAddress("0x0000000000000000000000000000000000005e11");
const TX = `0x${"ab".repeat(32)}` as Hex;

type Answers = { chainId?: unknown; code?: unknown; token?: unknown; decimals?: unknown; receipt?: unknown };
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
const DEPLOYED: Answers = { chainId: "0xaa36a7", code: "0x6080", token: `0x${"0".repeat(24)}${USDC.slice(2).toLowerCase()}`, decimals: word(6n) };

/** A chain whose answers can be changed; an Error is an RPC that does not answer, { error } a node's own error. */
function chain(answers: Answers) {
  const state = { answers, calls: 0 };
  const fetch: Fetch = async (_input, init) => {
    state.calls += 1;
    const { id, method, params } = JSON.parse(String(init?.body));
    const a = state.answers;
    const result = method === "eth_chainId" ? a.chainId : method === "eth_getCode" ? a.code : method === "eth_getTransactionReceipt" ? a.receipt : params[0].data === "0x313ce567" ? a.decimals : a.token;
    if (result instanceof Error) throw result;
    const error = result && typeof result === "object" && "error" in result ? (result as { error: unknown }).error : null;
    return new Response(JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result: result ?? null }), { status: 200 });
  };
  return { state, rpc: { url: "https://settlement.example", fetch } };
}

const DOWN = new TypeError("fetch failed");
const LIMITED = { error: { code: -32005, message: "limit exceeded" } };

test("a contract is not deployed only when its chain says so; what cannot be read is unknown", async () => {
  const read = async (answers: Answers, escrow: Address | null = ESCROW) => (await readDeployment(chain(answers).rpc, escrow, SEPOLIA)).status;
  assert.deepEqual(await readDeployment(chain(DEPLOYED).rpc, ESCROW, SEPOLIA), { status: "deployed", token: USDC, decimals: 6 });
  for (const [what, answers] of [
    ["no code at the address", { ...DEPLOYED, code: "0x" }],
    ["TOKEN() answers nothing", { ...DEPLOYED, token: "0x" }],
    ["decimals() answers nothing", { ...DEPLOYED, decimals: "0x" }],
    ["decimals() out of range", { ...DEPLOYED, decimals: word(77n) }],
  ] as const) {
    assert.equal(await read(answers), "not_deployed", what);
  }
  assert.equal(await read(DEPLOYED, null), "not_deployed", "no address");
  for (const at of ["chainId", "code", "token", "decimals"] as const) {
    assert.equal(await read({ ...DEPLOYED, [at]: DOWN }), "unknown", `${at}: no answer`);
    assert.equal(await read({ ...DEPLOYED, [at]: LIMITED }), "unknown", `${at}: the node's error`);
  }
  assert.equal(await read({ ...DEPLOYED, chainId: "0xb1" }), "unknown", "an RPC of another chain");
  assert.equal(await read({ ...DEPLOYED, code: null }), "unknown", "no code answer");
  assert.equal((await readDeployment(null, ESCROW, SEPOLIA)).status, "unknown", "an address and no RPC");
  assert.equal((await readDeployment(null, null, SEPOLIA)).status, "not_deployed", "neither");
});

const BUYER = getAddress("0x000000000000000000000000000000000000b0b0");
const VERDICT: VerdictMessageJson = {
  orderId: `0x${"11".repeat(32)}`,
  buyer: BUYER,
  promiseHash: `0x${"22".repeat(32)}`,
  settlementChainId: String(SEPOLIA),
  escrow: ESCROW,
  kind: 1,
  sellerShareBps: 8200,
  tca: { chainId: "8453", blockNumber: "100", routeHash: `0x${"33".repeat(32)}`, bestRouteHash: `0x${"44".repeat(32)}`, routeOut: "1", bestOut: "2", diffBps: -9 },
};

function settledLog(v: Pick<VerdictMessageJson, "orderId" | "buyer" | "kind" | "sellerShareBps">, address: Address = ESCROW) {
  return {
    address: address.toLowerCase(),
    topics: encodeEventTopics({ abi: ESCROW_ABI, eventName: "Settled", args: { orderId: v.orderId, buyer: v.buyer, seller: SELLER } }),
    data: encodeAbiParameters([{ type: "uint8" }, { type: "uint16" }, { type: "uint256" }, { type: "uint256" }], [v.kind, v.sellerShareBps, 82_000n, 18_000n]),
  };
}
const transferLog = { address: USDC.toLowerCase(), topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", word(1n), word(2n)], data: word(82_000n) };
const receiptOf = (v: Parameters<typeof settledLog>[0]) => ({ transactionHash: TX, status: "0x1", to: ESCROW.toLowerCase(), logs: [settledLog(v), transferLog] });

test("a settlement counts by its receipt: that escrow, that order, buyer, kind and share, and a success", async () => {
  const check = async (receipt: unknown, more: Answers = {}) => checkSettlement(chain({ ...DEPLOYED, receipt, ...more }).rpc, TX, VERDICT);
  const good = receiptOf(VERDICT);
  assert.deepEqual(await check(good), { ok: true });
  assert.deepEqual(await check({ ...good, logs: [transferLog, settledLog(VERDICT)] }), { ok: true });
  for (const [what, receipt] of [
    ["sent to another contract, the event and all", { ...good, to: OTHER }],
    ["a contract creation", { ...good, to: null }],
    ["no logs", { ...good, logs: [] }],
    ["logs are not a list", { ...good, logs: "none" }],
    ["the event from another contract", { ...good, logs: [settledLog(VERDICT, OTHER)] }],
    ["another order", { ...good, logs: [settledLog({ ...VERDICT, orderId: `0x${"12".repeat(32)}` })] }],
    ["another buyer", { ...good, logs: [settledLog({ ...VERDICT, buyer: OTHER })] }],
    ["another kind", { ...good, logs: [settledLog({ ...VERDICT, kind: 2 })] }],
    ["another share", { ...good, logs: [settledLog({ ...VERDICT, sellerShareBps: 8201 })] }],
    ["a transfer only", { ...good, logs: [transferLog] }],
    ["unreadable logs", { ...good, logs: [null, {}, { address: ESCROW, topics: "x", data: 1 }, { address: ESCROW, topics: [], data: "0x" }] }],
  ] as const) {
    assert.deepEqual(await check(receipt), { ok: false, reason: "other" }, what);
  }
  assert.deepEqual(await check({ ...good, status: "0x0", logs: [] }), { ok: false, reason: "failed" });
  assert.deepEqual(await check({ ...good, status: "0x0" }), { ok: false, reason: "failed" }, "a failed transaction, whatever its logs say");
  assert.deepEqual(await check(null), { ok: false, reason: "pending" });
  for (const [what, receipt, more] of [
    ["no answer", DOWN, {}],
    ["the node's error", LIMITED, {}],
    ["another transaction's receipt", { ...good, transactionHash: `0x${"ac".repeat(32)}` }, {}],
    ["no status", { ...good, status: undefined }, {}],
    ["not a receipt", "0x1", {}],
    ["an RPC of another chain", good, { chainId: "0xb1" }],
    ["the chain id cannot be read", good, { chainId: DOWN }],
    ["the chain id is nothing", good, { chainId: null }],
  ] as const) {
    assert.deepEqual(await check(receipt, more), { ok: false, reason: "unread" }, what);
  }
  assert.deepEqual(await checkSettlement(null, TX, VERDICT), { ok: false, reason: "unread" }, "no RPC");
});

// ---------------------------------------------------------------- in the cards

const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
const OUTS: Record<string, bigint> = { "LI.FI": 30_000n, KyberSwap: 30_010n, OpenOcean: 29_990n, "Uniswap v3 0.05% pool": 29_995n, "Uniswap v3 0.3% pool": 29_700n, "Uniswap v3 1% pool": 29_400n };

const marketOf = (outs: Record<string, bigint>): NonNullable<HskToolsConfig["market"]> => ({
  block: async () => 100n,
  blockHash: async () => word(0n) as Hex,
  balance: async () => ({ ok: true, balance: 10n ** 12n }),
  quote: async (leg, prefix, only) => {
    const route = (vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string, salt: number): RouteCandidate => ({
      ...uniswapDirectRoute(leg, prefix, 500),
      data: `0x${salt.toString(16).padStart(8, "0")}`,
      label: `${prefix}_${vendor}`,
      vendor,
      name: vendor,
      to: getAddress(to),
      quotedOut: 1n,
    });
    const all = [route("LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", 1), route("KyberSwap", KYBER, 2), route("OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64", 3)];
    return { candidates: all.filter((c) => !only || (only as readonly string[]).includes(c.vendor)), failures: [] };
  },
  measure: async (_leg, r) => ({ kind: "ok", out: outs[r.name]! * 100_000_000_000n, sent: 5_000_000n, gasUsed: 100_000 }),
});

const wallet = privateKeyToAccount(generatePrivateKey());
const REGISTER: HspRegister = { state: "confirmed", txHash: `0x${"cd".repeat(32)}`, reason: null };

/** A live payment that HSP confirmed and the relay registered, with nothing asked over the network. */
function liveHsp(amountRaw: string | null = "100000"): HspClient {
  const sim = createSimulatedHspClient({ nowSec: () => NOW });
  const flowOf = (known: FlowKnown): HspFlow => ({
    ...known,
    stage: "submitted",
    payment: { status: "payment-safe", attributionVerified: true, txHash: null, statusReason: null },
    registered: true,
    register: REGISTER,
    pendingLabel: null,
    pollingStopped: false,
  });
  return {
    ...sim,
    mode: "live",
    async createOrder(input) {
      const opened = await sim.createOrder(input);
      if (!opened.ok) return opened;
      const known: FlowKnown = { ...opened.value.known, orderId: orderIdForFlow("flow-1"), flowId: "flow-1", payTo: ESCROW, payer: wallet.address, amountRaw, simStage: null };
      return { ok: true, value: { known, flow: flowOf(known) } };
    },
    status: async (known) => ({ ok: true, value: { known, flow: flowOf(known) } }),
  };
}

function server(options: { hsp?: HspClient; settlement: ReturnType<typeof chain> | null; escrow?: Address | null; record: ReturnType<typeof chain>; clock?: { ms: number }; outs?: Record<string, bigint> }): HskTools {
  return createHskTools({
    baseRpc: { url: "https://base.example" },
    hsp: options.hsp ?? liveHsp(),
    settlement: { chainId: SEPOLIA, rpc: options.settlement?.rpc ?? null, escrow: options.escrow === undefined ? ESCROW : options.escrow },
    record177: { rpc: options.record.rpc, escrow: RECORD_ESCROW },
    ttlSeconds: 600,
    state: createStateSigner(["s".repeat(40)], () => NOW),
    now: () => options.clock?.ms ?? NOW * 1000,
    market: marketOf(options.outs ?? OUTS),
  });
}

function card(answer: ToolAnswer): Record<string, any> {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as { card: Record<string, any> }).card;
}

async function toSignedVerdict(tools: HskTools) {
  const state: StateBag = {};
  const run = async (name: string, args: Record<string, unknown>) => {
    const answer = await tools.run(name, { ...args, state });
    const shown = card(answer);
    Object.assign(state, (answer as { state?: StateBag }).state ?? {});
    return { shown, answer };
  };
  const offered = await run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  const commitmentId = String((offered.answer as Record<string, unknown>).commitmentId);
  const paid = await run("hsp_pay", { commitmentId });
  const { shown: verdict } = await run("verdict", { commitmentId });
  const t = verdict.typedData;
  const verdictSig = await wallet.signTypedData({ domain: t.domain, types: { Verdict: t.types.Verdict, TcaRecord: t.types.TcaRecord }, primaryType: "Verdict", message: t.message });
  const settle = async (on: HskTools, settlementTx?: Hex) => card(await on.run("settle_and_record", { commitmentId, verdictSig, state, ...(settlementTx ? { settlementTx } : {}) }));
  return { paid: paid.shown, verdict, message: t.message as VerdictMessageJson, settle };
}

const RECORD_DEPLOYED: Answers = { ...DEPLOYED, chainId: "0xb1" };

test("the verdict splits the amount that was paid and registered, not the fee the promise names", async () => {
  // How far the sold LI.FI route is from KyberSwap's, the best: within the freshness allowance, 9 bps past it, 24 past it.
  for (const [kind, outs, share] of [
    ["buy", OUTS, 10_000],
    ["partial", { ...OUTS, KyberSwap: 30_060n, "LI.FI": 30_003n }, 8_200],
    ["refund", { ...OUTS, KyberSwap: 30_103n }, 0],
  ] as const) {
    for (const amountRaw of ["99000", "100000", "100021", "101000"]) {
      const tools = server({ hsp: liveHsp(amountRaw), settlement: chain({ ...DEPLOYED }), record: chain(RECORD_DEPLOYED), outs });
      const { paid, verdict, message, settle } = await toSignedVerdict(tools);
      assert.equal(paid.amount.raw, amountRaw);
      // The kind and the share come from the routes alone; the signed document holds no amount.
      assert.deepEqual([verdict.verdict, message.sellerShareBps], [kind, share], amountRaw);
      assert.deepEqual(Object.keys(message).sort(), ["buyer", "escrow", "kind", "orderId", "promiseHash", "sellerShareBps", "settlementChainId", "tca"]);
      const seller = (BigInt(amountRaw) * BigInt(share)) / 10_000n; // rounded down, as the escrow does
      assert.deepEqual([verdict.seller.raw, verdict.buyer.raw], [seller.toString(), (BigInt(amountRaw) - seller).toString()], `${kind} of ${amountRaw}`);
      assert.equal((await settle(tools)).settle.status, "ready");
    }
  }
  // No amount, no verdict: the fee is never assumed.
  const tools = server({ hsp: liveHsp(null), settlement: chain({ ...DEPLOYED }), record: chain(RECORD_DEPLOYED) });
  const state: StateBag = {};
  const run = async (name: string, args: Record<string, unknown>) => {
    const answer = await tools.run(name, { ...args, state });
    Object.assign(state, (answer as { state?: StateBag }).state ?? {});
    return answer as Record<string, any>;
  };
  const { commitmentId } = await run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  assert.equal((await run("hsp_pay", { commitmentId })).ok, true);
  assert.equal((await run("verdict", { commitmentId })).error, "payment_not_confirmed");
});

test("settle_and_record: the record opens only for the settlement the network shows", async () => {
  const settlement = chain({ ...DEPLOYED });
  const tools = server({ settlement, record: chain(RECORD_DEPLOYED) });
  const { settle, message, paid } = await toSignedVerdict(tools);
  assert.deepEqual(paid.register, REGISTER, "the payment card carries the relay's register");

  const first = await settle(tools);
  assert.equal(first.settle.status, "ready");
  assert.equal(first.settle.tx.to, ESCROW);
  assert.deepEqual([first.record.status, first.record.settlementTx, first.record.reason, first.record.tx], ["waiting_settlement", null, null, null]);

  const waits = async (receipt: unknown, reason: keyof typeof SETTLEMENT_REASONS) => {
    settlement.state.answers = { ...DEPLOYED, receipt };
    const again = await settle(tools, TX);
    assert.deepEqual([again.record.status, again.record.settlementTx, again.record.reason, again.record.tx], ["waiting_settlement", null, SETTLEMENT_REASONS[reason], null]);
    assert.deepEqual(again.settle, first.settle, "the settle transaction stays the same");
  };
  const good = receiptOf(message);
  await waits(null, "pending");
  await waits({ ...good, status: "0x0", logs: [] }, "failed");
  await waits({ ...good, to: OTHER }, "other");
  await waits({ ...good, logs: [settledLog({ ...message, orderId: `0x${"12".repeat(32)}` })] }, "other");
  await waits(DOWN, "unread");

  settlement.state.answers = { ...DEPLOYED, receipt: good };
  const done = await settle(tools, TX);
  assert.deepEqual([done.record.status, done.record.settlementTx, done.record.reason, done.record.settlementNetwork], ["ready", TX, null, "HSP QA Ethereum Sepolia"]);
  assert.equal(done.record.tx.to, RECORD_ESCROW);
  assert.ok(String(done.record.tx.data).includes(TX.slice(2)), "the record carries that hash");
  assert.deepEqual(done.settle, first.settle);

  // Another server that cannot read the escrow's deployment, but reads the receipt: the settlement shows the escrow.
  const half = chain({ ...DEPLOYED, code: DOWN, receipt: good });
  assert.deepEqual((await settle(server({ settlement: half, record: chain(RECORD_DEPLOYED) }), TX)).settle, first.settle);
});

test("settle_and_record: what cannot be read is unknown, and offers no transaction", async () => {
  const { settle } = await toSignedVerdict(server({ settlement: chain(DEPLOYED), record: chain(RECORD_DEPLOYED) }));
  const down = chain({ ...DEPLOYED, chainId: DOWN });
  const unreadSettlement = await settle(server({ settlement: down, record: chain(RECORD_DEPLOYED) }));
  assert.deepEqual([unreadSettlement.settle.status, unreadSettlement.settle.tx, unreadSettlement.record.status], ["unknown", null, "waiting_settlement"]);
  assert.deepEqual(unreadSettlement.mode.contracts, { settlement: "unknown", record177: "deployed" });
  assert.deepEqual(unreadSettlement.badges, ["Settlement escrow could not be read"]);
  const unreadRecord = await settle(server({ settlement: chain(DEPLOYED), record: chain({ ...RECORD_DEPLOYED, code: LIMITED }) }));
  assert.deepEqual([unreadRecord.settle.status, unreadRecord.record.status, unreadRecord.record.tx], ["ready", "unknown", null]);
  assert.deepEqual(unreadRecord.badges, ["HashKey Chain record contract could not be read"]);
  const none = await settle(server({ settlement: chain({ ...DEPLOYED, code: "0x" }), record: chain({ ...RECORD_DEPLOYED, code: "0x" }) }));
  assert.deepEqual([none.settle.status, none.record.status], ["not_deployed", "not_deployed"]);
  assert.deepEqual(none.badges, ["Settlement escrow not deployed", "HashKey Chain record contract not deployed"]);
  // A verdict over another escrow than this server's: nothing is said about that one, and nothing is offered.
  const moved = await settle(server({ settlement: chain(DEPLOYED), escrow: OTHER, record: chain(RECORD_DEPLOYED) }));
  assert.deepEqual([moved.settle.status, moved.settle.escrow, moved.settle.tx], ["unknown", ESCROW, null]);
});

test("a failed read is kept ten seconds, and a contract once seen there stays there", async () => {
  const clock = { ms: NOW * 1000 };
  const settlement = chain({ ...DEPLOYED, chainId: DOWN });
  const tools = server({ settlement, record: chain(RECORD_DEPLOYED), clock });
  const contracts = async () => card(await tools.run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 })).mode.contracts.settlement as string;
  assert.equal(await contracts(), "unknown");
  settlement.state.answers = DEPLOYED;
  clock.ms += 9_000;
  assert.equal(await contracts(), "unknown", "within ten seconds it is not asked again");
  clock.ms += 1_000;
  assert.equal(await contracts(), "deployed");
  settlement.state.answers = { ...DEPLOYED, chainId: DOWN };
  clock.ms += 4 * 60_000;
  const calls = settlement.state.calls;
  assert.equal(await contracts(), "deployed");
  assert.equal(settlement.state.calls, calls, "five minutes");
  clock.ms += 61_000;
  assert.equal(await contracts(), "deployed", "the read failed, and the contract is still the one seen");
  assert.ok(settlement.state.calls > calls, "it was asked");
  settlement.state.answers = { ...DEPLOYED, code: "0x" };
  clock.ms += 10_000;
  assert.equal(await contracts(), "not_deployed", "the chain's own answer is taken");
});
