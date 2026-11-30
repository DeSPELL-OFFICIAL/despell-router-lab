/*
  The six tools end to end on the recorded block: seller commitment (partial),
  simulated HSP payment signed by a test wallet, the buyer's comparison, the
  verdict signed by the same wallet, the settle/record card, and the swap card.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSimulatedHspClient, orderIdForFlow, type HspClient, type HspFlow } from "../src/hsp.ts";
import { ESCROW_ABI } from "../src/escrow.ts";
import type { Fetch } from "../src/rpc.ts";
import { createHskTools, HSK_TOOLS, type ToolAnswer } from "../src/tools.ts";
import { uniswapDirectRoute } from "../src/vendors.ts";
import { loadRecording, replayFetch } from "./replay.ts";

const recording = loadRecording();
const createdMs = recording.commitment.createdAt * 1000;
const RECORD_ESCROW = getAddress("0x00000000000000000000000000000000000177e5");
const USDT_177 = getAddress("0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029");

/** HashKey Chain RPC stand-in: the record escrow is deployed there. */
const chain177: Fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body));
  const call = body.method === "eth_call" ? String(body.params[0].data) : "";
  const result =
    body.method === "eth_chainId"
      ? "0xb1"
      : body.method === "eth_getCode"
        ? "0x6080"
        : call === "0x313ce567"
          ? `0x${"6".padStart(64, "0")}`
          : call.startsWith("0x1626ba7e")
          ? call.includes("ab".repeat(200))
            ? `0x1626ba7e${"0".repeat(56)}`
            : `0xffffffff${"0".repeat(56)}`
          : body.method === "eth_call"
            ? `0x${"0".repeat(24)}${USDT_177.slice(2).toLowerCase()}`
            : null;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
};

function tools(options: { record177?: boolean; hsp?: HspClient; maxEntries?: number } = {}) {
  const replay = replayFetch(recording);
  const t = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: replay.fetch },
    hsp: options.hsp ?? createSimulatedHspClient({ nowSec: () => recording.commitment.createdAt }),
    ...(options.maxEntries ? { maxEntries: options.maxEntries } : {}),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: chain177 }, escrow: options.record177 === false ? null : RECORD_ESCROW },
    ttlSeconds: 600,
    now: () => createdMs,
    market: {
      vendorOptions: { fetch: replay.fetch },
      // The swap card's own quote and simulation for the person's address are not in the recording.
      quoteOne: async (_vendor, leg) => ({
        ...uniswapDirectRoute(leg, "swap", 500),
        vendor: "KyberSwap",
        name: "KyberSwap",
        to: getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"),
      }),
    },
  });
  return { t, replay };
}

function ok(answer: ToolAnswer): Record<string, any> {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as { card: Record<string, any> }).card;
}

test("tool list: six chat tools in the OpenAI function format", () => {
  assert.deepEqual(
    HSK_TOOLS.map((t) => t.function.name),
    ["seller_commitment", "hsp_pay", "verify_best_execution", "verdict", "settle_and_record", "swap_card"],
  );
  for (const t of HSK_TOOLS) assert.equal(t.function.parameters.type, "object");
});

test("partial scene end to end: commitment, simulated payment, comparison, verdict, settle and record", async () => {
  const { t, replay } = tools();
  const wallet = privateKeyToAccount(generatePrivateKey());

  const commit = await t.run("seller_commitment", { sellToken: "USDC", buyToken: "ETH", amount: "5", chainId: 8453, scene: "partial" });
  const card = ok(commit);
  const id = (commit as unknown as { commitmentId: string }).commitmentId;
  assert.equal(card.kind, "seller_commitment");
  assert.equal(card.blockNumber, "64143677");
  assert.equal(card.fee.formatted, "0.1");
  assert.equal(card.router.status, "simulated");
  assert.ok(card.badges.includes("HSP QA not allowed yet · simulated"));
  assert.deepEqual(card.mode.contracts, { settlement: "not_deployed", record177: "deployed" });

  // The verdict needs a payment first.
  assert.equal((await t.run("verdict", { commitmentId: id })).ok, false);

  const pay = ok(await t.run("hsp_pay", { commitmentId: id }));
  assert.equal(pay.kind, "hsp_payment");
  assert.equal(pay.steps[0].state, "done");
  const prepared = ok(await t.run("hsp_prepare", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, payer: wallet.address }));
  const typed = prepared.typedData;
  const paySig = await wallet.signTypedData({
    domain: typed.domain,
    types: { SimulatedHspPayment: typed.types.SimulatedHspPayment },
    primaryType: "SimulatedHspPayment",
    message: { ...typed.message, amount: BigInt(typed.message.amount) },
  });
  const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
    // Another wallet cannot take over the payment once a payer is set.
  const intruder = privateKeyToAccount(generatePrivateKey());
  assert.equal((await t.run("hsp_prepare", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, payer: intruder.address }) as { error?: string }).error, "payer_mismatch");
  ok(await t.run("hsp_finalize", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, signature: paySig, confirmed }));
  const status = ok(await t.run("hsp_submit", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, confirmed }));
  assert.equal(status.ready, true);
  // Paying again returns the same order, not a second one, and not its pay token.
  const again = ok(await t.run("hsp_pay", { commitmentId: id }));
  assert.equal(again.flowId, pay.flowId);
  assert.equal(again.payToken, null);

  const comparison = ok(await t.run("verify_best_execution", { commitmentId: id }));
  assert.equal(comparison.kind, "same_block_comparison");
  assert.ok(comparison.rows.length >= 3);
  assert.equal(comparison.rows[0].sold, true);
  assert.equal(comparison.sold.diffBps, -11);

  const verdict = ok(await t.run("verdict", { commitmentId: id }));
  assert.equal(verdict.verdict, "partial");
  assert.equal(verdict.sellerShareBps, 7800);
  assert.equal(verdict.seller.raw, "78000");
  assert.equal(verdict.buyer.raw, "22000");
  assert.equal(verdict.signer, wallet.address);
  const vt = verdict.typedData;
  const types = { Verdict: vt.types.Verdict, TcaRecord: vt.types.TcaRecord };
  const verdictSig = await wallet.signTypedData({ domain: vt.domain, types, primaryType: "Verdict", message: vt.message });

  // Someone else's signature is refused.
  const stranger = privateKeyToAccount(generatePrivateKey());
  const strangerSig = await stranger.signTypedData({ domain: vt.domain, types, primaryType: "Verdict", message: vt.message });
  assert.equal((await t.run("settle_and_record", { commitmentId: id, verdictSig: strangerSig }) as { error?: string }).error, "bad_signature");

  const settled = ok(await t.run("settle_and_record", { commitmentId: id, verdictSig }));
  assert.equal(settled.signer.verified, true);
  assert.equal(settled.settle.status, "simulated");
  assert.equal(settled.record.status, "ready");
  assert.equal(settled.record.settlementNetwork, "HSP QA simulated");
  assert.equal(settled.record.tx.to, RECORD_ESCROW);
  const decoded = decodeFunctionData({ abi: ESCROW_ABI, data: settled.record.tx.data as Hex });
  assert.equal(decoded.functionName, "record");
  const [onChainVerdict, onChainSig, network, ref] = decoded.args as unknown as [Record<string, any>, Hex, string, Hex];
  assert.equal(onChainSig, verdictSig);
  assert.equal(network, "HSP QA simulated");
  assert.equal(ref, `0x${"0".repeat(64)}`);
  assert.equal(onChainVerdict.buyer, wallet.address);
  assert.equal(onChainVerdict.sellerShareBps, 7800);
  assert.equal(onChainVerdict.tca.diffBps, -11);

  const swap = ok(await t.run("swap_card", { commitmentId: id, account: wallet.address }));
  assert.equal(swap.which, "best_found");
  assert.equal(swap.account, wallet.address);
  // The simulation from a wallet that holds no USDC fails, so the card stays off.
  assert.equal(swap.simulation.status, "failed");
  assert.equal(replay.unmatched.filter((u) => !u.includes("eth_simulateV1")).length, 0, replay.unmatched.join("\n"));
});

test("a commitment can be handed back to another server instance, but not a changed one", async () => {
  const first = tools();
  const commit = await first.t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene: "good" });
  const { commitmentId, commitment } = commit as unknown as { commitmentId: string; commitment: Record<string, any> };
  const second = tools();
  assert.equal((await second.t.run("hsp_pay", { commitmentId }) as { error?: string }).error, "unknown_commitment");
  const changed = structuredClone(commitment);
  changed.promise.promisedOut = "1";
  assert.equal((await second.t.run("hsp_pay", { commitmentId, commitment: changed }) as { error?: string }).error, "commitment_invalid");
  assert.equal(ok(await second.t.run("hsp_pay", { commitmentId, commitment })).kind, "hsp_payment");
});

test("a payment is reached only with its commitment and the pay token from the call that opened it", async () => {
  const { t } = tools();
  const a = await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene: "good" });
  const idA = (a as unknown as { commitmentId: string }).commitmentId;
  const pay = ok(await t.run("hsp_pay", { commitmentId: idA }));
  const otherId = `c_${"0".repeat(32)}`;
  const wallet = privateKeyToAccount(generatePrivateKey());
  assert.equal((await t.run("hsp_prepare", { commitmentId: otherId, flowId: pay.flowId, payToken: pay.payToken, payer: wallet.address }) as { error?: string }).error, "unknown_flow");
  assert.equal((await t.run("hsp_status", { flowId: pay.flowId }) as { error?: string }).error, "invalid_arguments");
  // Knowing the commitment id gets the card again, but no pay token: the payment cannot be taken over.
  const again = ok(await t.run("hsp_pay", { commitmentId: idA }));
  assert.equal(again.payToken, null);
  const guess = "0".repeat(32);
  assert.equal((await t.run("hsp_prepare", { commitmentId: idA, flowId: pay.flowId, payToken: guess, payer: wallet.address }) as { error?: string }).error, "unknown_flow");
  assert.equal(ok(await t.run("hsp_status", { commitmentId: idA, flowId: pay.flowId, payToken: pay.payToken })).kind, "hsp_status");
});

test("live HSP: a handed-back commitment is never sent to the relay for signing", async () => {
  const first = tools();
  const commit = await first.t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene: "good" });
  const { commitmentId, commitment } = commit as unknown as { commitmentId: string; commitment: Record<string, any> };
  let orders = 0;
  const sim = createSimulatedHspClient({ nowSec: () => recording.commitment.createdAt });
  const live = { ...sim, mode: "live" as const, createOrder: async (...args: Parameters<typeof sim.createOrder>) => (orders++, sim.createOrder(...args)) };
  const replay = replayFetch(recording);
  const second = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: replay.fetch },
    hsp: live,
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: chain177 }, escrow: null },
    ttlSeconds: 600,
    now: () => createdMs,
    market: { vendorOptions: { fetch: replay.fetch } },
  });
  assert.equal((await second.run("hsp_pay", { commitmentId, commitment }) as { error?: string }).error, "commitment_not_ours");
  assert.equal(orders, 0);
  assert.equal(second.peek(commitmentId), null, "nothing is kept from a refused hand-back");
});

async function commitId(t: ReturnType<typeof tools>["t"], scene = "good"): Promise<string> {
  const answer = await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453, scene });
  return (answer as unknown as { commitmentId: string }).commitmentId;
}

test("one order per commitment: a failed status read is an error, not a second order, and two calls at once open one", async () => {
  const sim = createSimulatedHspClient({ nowSec: () => recording.commitment.createdAt });
  let orders = 0;
  let statusFails = false;
  const hsp: HspClient = {
    ...sim,
    createOrder: async (input) => (orders++, sim.createOrder(input)),
    status: async (flowId, refresh) => (statusFails ? { ok: false, error: "hsp_unavailable", message: "down" } : sim.status(flowId, refresh)),
  };
  const { t } = tools({ hsp });
  const id = await commitId(t);
  const [a, b] = await Promise.all([t.run("hsp_pay", { commitmentId: id }), t.run("hsp_pay", { commitmentId: id })]);
  assert.equal(orders, 1);
  assert.equal(ok(a).flowId, ok(b).flowId);
  assert.equal([ok(a).payToken, ok(b).payToken].filter(Boolean).length, 1, "only the opening answer carries the pay token");
  statusFails = true;
  assert.equal((await t.run("hsp_pay", { commitmentId: id }) as { error?: string }).error, "hsp_unavailable");
  assert.equal(orders, 1);
});

test("a verdict, once made, is fixed: checking again does not change what the buyer signs", async () => {
  const { t } = tools();
  const wallet = privateKeyToAccount(generatePrivateKey());
  const id = await commitId(t, "partial");
  const pay = ok(await t.run("hsp_pay", { commitmentId: id }));
  const prepared = ok(await t.run("hsp_prepare", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, payer: wallet.address }));
  const typed = prepared.typedData;
  const sig = await wallet.signTypedData({ domain: typed.domain, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: BigInt(typed.message.amount) } });
  const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
  ok(await t.run("hsp_finalize", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, signature: sig, confirmed }));
  ok(await t.run("hsp_submit", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, confirmed }));
  const first = ok(await t.run("verdict", { commitmentId: id }));
  const again = ok(await t.run("verify_best_execution", { commitmentId: id }));
  assert.equal(again.fixedByVerdict, true);
  assert.equal(ok(await t.run("verdict", { commitmentId: id })).digest, first.digest);
});

test("a contract-wallet buyer's verdict signature is checked through ERC-1271", async () => {
  const contractWallet = getAddress("0x00000000000000000000000000000000000c0de1");
  const flow: HspFlow = {
    flowId: "sim_contract",
    orderId: orderIdForFlow("sim_contract"),
    stage: "submitted",
    payTo: getAddress("0x0000000000000000000000000000000000000000"),
    chainId: 11155111,
    network: "sepolia",
    token: getAddress("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"),
    decimals: 6,
    priceUsd: "0.10",
    promiseHash: `0x${"0".repeat(64)}`,
    promiseSignature: null,
    routerAddress: getAddress("0x0000000000000000000000000000000000000000"),
    payer: contractWallet,
    amountRaw: "100000",
    payment: { status: "payment-safe", attributionVerified: true, txHash: null, statusReason: null },
    registered: true,
    pendingLabel: null,
    pollingStopped: false,
  };
  const sim = createSimulatedHspClient({ nowSec: () => recording.commitment.createdAt });
  const hsp: HspClient = { ...sim, createOrder: async () => ({ ok: true, value: flow }), status: async () => ({ ok: true, value: flow }) };
  const { t } = tools({ hsp });
  const id = await commitId(t);
  ok(await t.run("hsp_pay", { commitmentId: id }));
  ok(await t.run("verdict", { commitmentId: id }));
  // chain177 answers isValidSignature with the ERC-1271 magic value for this long signature only.
  const longSig = `0x${"ab".repeat(200)}`;
  const settled = ok(await t.run("settle_and_record", { commitmentId: id, verdictSig: longSig }));
  assert.deepEqual(settled.signer, { address: contractWallet, verified: true, kind: "contract" });
  assert.equal((await t.run("settle_and_record", { commitmentId: id, verdictSig: `0x${"cd".repeat(200)}` }) as { error?: string }).error, "bad_signature");
});

test("entries with a payment are never pushed out; without room a new commitment is refused", async () => {
  const { t } = tools({ maxEntries: 2 });
  const a = await commitId(t);
  ok(await t.run("hsp_pay", { commitmentId: a }));
  const b = await commitId(t);
  const c = await commitId(t); // pushes out b (no payment), keeps a
  assert.ok(t.peek(a));
  assert.equal(t.peek(b), null);
  ok(await t.run("hsp_pay", { commitmentId: c }));
  const d = await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  assert.equal((d as { error?: string }).error, "server_busy");
  assert.ok(t.peek(a) && t.peek(c));
});

test("a handed-back commitment must not be expired", async () => {
  const first = tools();
  const commit = await first.t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
  const { commitmentId, commitment } = commit as unknown as { commitmentId: string; commitment: Record<string, any> };
  const late = createHskTools({
    baseRpc: { url: "https://mainnet.base.org", fetch: replayFetch(recording).fetch },
    hsp: createSimulatedHspClient(),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: chain177 }, escrow: null },
    ttlSeconds: 600,
    now: () => (Number(commitment.promise.expiresAt) + 1) * 1000,
  });
  assert.equal((await late.run("verify_best_execution", { commitmentId, commitment }) as { error?: string }).error, "commitment_expired");
  assert.equal(late.peek(commitmentId), null);
});

test("bad input is refused with our sentence", async () => {
  const { t } = tools({ record177: false });
  const pair = await t.run("seller_commitment", { sellToken: "WETH", buyToken: "USDC", amount: "5", chainId: 8453 });
  assert.equal((pair as { error?: string }).error, "unsupported_pair");
  const big = await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "1000", chainId: 8453 });
  assert.equal((big as { error?: string }).error, "amount_out_of_range");
  assert.equal((await t.run("nope", {}) as { error?: string }).error, "unknown_tool");
  assert.equal((await t.run("hsp_pay", { commitmentId: "../etc" }) as { error?: string }).error, "invalid_arguments");
});

/** Tools on an offline market whose measurements change on every call, so two comparisons never agree. */
function driftingTools() {
  let calls = 0;
  const leg = { chainId: 8453, sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), buyToken: getAddress("0x4200000000000000000000000000000000000006"), sellAmount: 5_000_000n, taker: getAddress("0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A") };
  const vendorRoute = (label: string, vendor: "LI.FI" | "KyberSwap" | "OpenOcean", to: string) => ({ ...uniswapDirectRoute(leg, label, 500), label, vendor, name: vendor, to: getAddress(to), quotedOut: 1n });
  const t = createHskTools({
    baseRpc: { url: "http://unused.invalid" },
    hsp: createSimulatedHspClient({ nowSec: () => recording.commitment.createdAt }),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: chain177 }, escrow: RECORD_ESCROW },
    ttlSeconds: 600,
    now: () => createdMs,
    market: {
      block: async () => 100n,
      balance: async () => ({ ok: true, balance: 10n ** 12n }),
      quote: async (_leg, prefix) => ({
        candidates: [
          vendorRoute(`${prefix}_lifi`, "LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"),
          vendorRoute(`${prefix}_kyber`, "KyberSwap", "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"),
          vendorRoute(`${prefix}_oo`, "OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"),
        ],
        failures: [],
      }),
      measure: async (_leg, route) => {
        calls += 1;
        const out = 3_000_000_000_000_000n - BigInt(route.label.length) * 1_000_000_000_000n + BigInt(calls);
        return { kind: "ok", out, sent: 5_000_000n, gasUsed: 100_000 };
      },
    },
  });
  return t;
}

async function paySimulated(t: ReturnType<typeof driftingTools>, id: string) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const pay = ok(await t.run("hsp_pay", { commitmentId: id }));
  const prepared = ok(await t.run("hsp_prepare", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, payer: wallet.address }));
  const typed = prepared.typedData;
  const sig = await wallet.signTypedData({ domain: typed.domain, types: { SimulatedHspPayment: typed.types.SimulatedHspPayment }, primaryType: "SimulatedHspPayment", message: { ...typed.message, amount: BigInt(typed.message.amount) } });
  const confirmed = { payTo: prepared.payTo, payer: prepared.payer, amountRaw: prepared.amountRaw };
  const finalized = ok(await t.run("hsp_finalize", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, signature: sig, confirmed }));
  const status = ok(await t.run("hsp_submit", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken, confirmed }));
  return { pay, prepared, finalized, status };
}

test("verdicts and comparisons asked at once still give one verdict, and the comparison it was made from", async () => {
  const t = driftingTools();
  const id = (await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }) as unknown as { commitmentId: string }).commitmentId;
  await paySimulated(t, id);
  const answers = await Promise.all([
    t.run("verdict", { commitmentId: id }),
    t.run("verify_best_execution", { commitmentId: id }),
    t.run("verdict", { commitmentId: id }),
    t.run("verdict", { commitmentId: id }),
    t.run("verify_best_execution", { commitmentId: id }),
  ]);
  const verdicts = [answers[0]!, answers[2]!, answers[3]!].map(ok);
  assert.equal(new Set(verdicts.map((v) => v.digest)).size, 1, "every caller got the same verdict");
  // Any comparison answered after the verdict exists is the verdict's own; one that finished earlier may be older.
  const later = ok(await t.run("verify_best_execution", { commitmentId: id }));
  assert.equal(later.fixedByVerdict, true);
  assert.deepEqual(later.tca, verdicts[0]!.comparison.tca);
  assert.equal(ok(await t.run("verdict", { commitmentId: id })).digest, verdicts[0]!.digest);
});

test("payment card actions say when the payment is simulated", async () => {
  const t = driftingTools();
  const id = (await t.run("seller_commitment", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }) as unknown as { commitmentId: string }).commitmentId;
  const { pay, prepared, finalized, status } = await paySimulated(t, id);
  for (const card of [pay, prepared, finalized, status]) {
    assert.equal(card.simulated, true, card.kind);
    assert.equal(card.mode.hsp, "simulated", card.kind);
    assert.ok(card.badges.includes("HSP QA not allowed yet · simulated"), card.kind);
  }
  const polled = ok(await t.run("hsp_status", { commitmentId: id, flowId: pay.flowId, payToken: pay.payToken }));
  assert.equal(polled.simulated, true);
});
