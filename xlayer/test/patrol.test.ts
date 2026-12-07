// The live patrol: card checks, the change detector, the round trip probe and the pool reading against fake RPCs,
// and the pins it builds, which the circuit must judge the same way as the rule function.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeOutput, encodeInput } from "../src/bits.ts";
import { buildJudgmentCircuit } from "../src/circuit.ts";
import { evaluate } from "../src/netlist.ts";
import { judge } from "../src/rule.ts";
import { cardAfterReading, cardText, LIVE_NONE, parseCard, type Address, type Hash, type PoolCard, type PoolLiveReading } from "../src/patrol/card.ts";
import { codeHashMatchesCard, diffPoolCard, v3RoundTripFeeBps } from "../src/patrol/diff.ts";
import {
  cardWriteRefusal,
  codeFamilyKey,
  holdReason,
  liveJudgmentInput,
  NO_OPERATOR_BLOCKS,
  operatorBlocked,
  parseOperatorBlocks,
  patrolPool,
  platformHold,
  probeTargetFor,
  X_LAYER_SEEDED_POOL,
  X_LAYER_V3,
} from "../src/patrol/live.ts";
import {
  freshProbeAddress,
  newProbeNonce,
  openingRoundTripFrom,
  PROBE_CALL_GAS,
  PROBE_GAS_PRICE_WEI,
  probeFromResult,
  ROUND_TRIP_SELECTOR,
  roundTripAmounts,
  roundTripReadingFrom,
  runRoundTrips,
  type RoundTripProbe,
} from "../src/patrol/probe.ts";
import { ROUND_TRIP_PROBE_RUNTIME } from "../src/patrol/probe-code.ts";
import { EIP1967_BEACON_SLOT, EIP1967_IMPLEMENTATION_SLOT, readV3Pool } from "../src/patrol/read.ts";
import { CallReverted, httpJsonRpc, RpcUnavailable, type Hex, type JsonRpc } from "../src/patrol/rpc.ts";

const keccak = (data: Hex): Hex => `0x${createHash("keccak-256").update(Buffer.from(data.slice(2), "hex")).digest("hex")}`;
const h = (n: number): Hash => `0x${n.toString(16).padStart(64, "0")}`;
const a = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const word = (value: bigint | string) => BigInt(value).toString(16).padStart(64, "0");
const NOW = 1_796_222_400_000;
const NONCE = "0123456789abcdef0123456789abcdef";
const HOUR = 60 * 60_000;

const USDT0 = "0x779ded0c9e1022225f8e0630b35a9b54be713736" as Address;
const POOL = X_LAYER_SEEDED_POOL;

const CARD: PoolCard = {
  chainId: 196,
  pool: POOL,
  family: "uniswap_v3",
  origin: "seeded",
  tokens: [USDT0, X_LAYER_V3.wokb],
  codeHash: h(1),
  tokenCodeHashes: [h(2), h(3)],
  tokenImplementations: [a(0x1ec7), null],
  tokenImplementationCodeHashes: [h(4), null],
  authority: { owner: a(0x6a88), paused: null, feeRaw: "500", implementation: null, implementationCodeHash: null },
  baseline: {
    lastReservesRaw: ["55000000000", "1000000000000000000000"],
    reservePeakRaw: ["60000000000", "1100000000000000000000"],
    reserveLowRaw: null,
    roundTripLossBps: 9,
    samples: 1,
  },
  trust: "unknown",
  capMultiplier: 0,
  checkedAtMs: NOW - HOUR,
  checkedBlock: 1_000,
};

/** The reading that matches CARD exactly. */
const LIVE: PoolLiveReading = {
  block: 1_100,
  codeHash: h(1),
  tokenCodeHashes: [h(2), h(3)],
  tokenImplementations: [a(0x1ec7), LIVE_NONE],
  tokenImplementationCodeHashes: [h(4), LIVE_NONE],
  owner: a(0x6a88),
  paused: LIVE_NONE,
  feeRaw: "500",
  implementation: LIVE_NONE,
  implementationCodeHash: LIVE_NONE,
  reservesRaw: ["55000000000", "1000000000000000000000"],
};

const probe = (size: RoundTripProbe["size"], lossBps: number | null, sellReverted: boolean | null): RoundTripProbe => ({
  size,
  amountIn: 1000n,
  status: sellReverted === true ? "sell_reverted" : lossBps === null ? "not_measurable" : "ok",
  bought: null,
  soldBack: null,
  lossBps,
  sellReverted,
});
const CLEAN_PROBES = [probe("small", 9, false), probe("mid", 9, false), probe("large", 9, false)];

const kinds = (card: PoolCard, live: PoolLiveReading, nowMs = NOW, roundTrip: Parameters<typeof diffPoolCard>[3] = null) =>
  diffPoolCard(card, live, nowMs, roundTrip).map((change) => change.kind);

// ── Cards ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("a card survives JSON and parses back the same", () => {
  assert.deepEqual(parseCard(JSON.parse(cardText(CARD))), CARD);
});

test("a card out of shape is refused, naming the field", () => {
  const json = JSON.parse(cardText(CARD)) as Record<string, unknown>;
  assert.throws(() => parseCard({ ...json, chainId: 1 }), /chainId/u);
  assert.throws(() => parseCard({ ...json, pool: POOL.toUpperCase().replace("0X", "0x") }), /pool: not a lowercase address/u);
  assert.throws(() => parseCard({ ...json, extra: 1 }), /unknown field extra/u);
  assert.throws(() => parseCard({ ...json, trust: "open" }), /trust/u);
  assert.throws(() => parseCard({ ...json, tokenImplementationCodeHashes: [null, null] }), /tokenImplementations\[0\]/u);
  assert.throws(() => parseCard({ ...json, baseline: { ...(json.baseline as object), lastReservesRaw: ["1e9", "1"] } }), /lastReservesRaw\[0\]/u);
});

test("every committed card parses and names its own file", () => {
  const dir = fileURLToPath(new URL("../cards/196/", import.meta.url));
  const files = readdirSync(dir).filter((file) => /^0x[0-9a-f]{40}\.json$/u.test(file));
  assert.ok(files.includes(`${POOL}.json`), "the seeded pool has a card");
  for (const file of files) {
    const card = parseCard(JSON.parse(readFileSync(`${dir}${file}`, "utf8")));
    assert.equal(`${card.pool}.json`, file);
    assert.equal(readFileSync(`${dir}${file}`, "utf8"), cardText(card), `${file} is written the way cardText writes it`);
  }
  assert.deepEqual(parseOperatorBlocks(JSON.parse(readFileSync(`${dir}operator-blocks.json`, "utf8"))), NO_OPERATOR_BLOCKS);
});

test("a first card starts unknown with no cap; a later one folds the peak and counts the sample", () => {
  const first = cardAfterReading({ previous: null, pool: POOL, family: "uniswap_v3", tokens: CARD.tokens, live: LIVE, roundTripLossBps: 9, nowMs: NOW, trust: "trusted" });
  assert.equal(first.trust, "unknown");
  assert.equal(first.capMultiplier, 0);
  assert.equal(first.baseline.samples, 1);
  assert.deepEqual(first.tokenImplementations, [a(0x1ec7), null]);
  assert.equal(first.authority.paused, null);
  assert.equal(first.checkedBlock, LIVE.block);

  const later = cardAfterReading({
    previous: { ...CARD, trust: "probation", capMultiplier: 0.32 },
    pool: POOL,
    family: "uniswap_v3",
    tokens: CARD.tokens,
    live: { ...LIVE, reservesRaw: ["70000000000", "900000000000000000000"] },
    roundTripLossBps: null,
    nowMs: NOW,
    trust: "restricted",
  });
  assert.deepEqual(later.baseline.reservePeakRaw, ["70000000000", "1100000000000000000000"]);
  assert.equal(later.baseline.samples, 2);
  assert.equal(later.baseline.roundTripLossBps, 9, "an unmeasured loss keeps the last one");
  assert.equal(later.trust, "restricted");
  assert.equal(later.capMultiplier, 0.1, "held to the new stage's ceiling");
});

test("a card is never written from a reading with an unread field", () => {
  assert.throws(
    () => cardAfterReading({ previous: null, pool: POOL, family: "uniswap_v3", tokens: CARD.tokens, live: { ...LIVE, owner: null }, roundTripLossBps: 9, nowMs: NOW, trust: "unknown" }),
    /unread fields: owner/u,
  );
});

// ── Change detector ────────────────────────────────────────────────────────────────────────────────────────────

test("the matching reading has no change", () => {
  assert.deepEqual(kinds(CARD, LIVE, NOW, { lossBps: 9, sellReverted: false }), []);
});

test("code, token code, token implementation and pool implementation changes", () => {
  assert.deepEqual(kinds(CARD, { ...LIVE, codeHash: h(9) }), ["code_changed"]);
  const token = diffPoolCard(CARD, { ...LIVE, tokenImplementations: [a(0xbad), LIVE_NONE] }, NOW);
  assert.deepEqual(token, [{ kind: "token_code_changed", before: `token0_implementation:${a(0x1ec7)}`, after: `token0_implementation:${a(0xbad)}` }]);
  assert.deepEqual(kinds(CARD, { ...LIVE, tokenImplementationCodeHashes: [h(5), LIVE_NONE] }), ["token_code_changed"]);
  assert.deepEqual(kinds(CARD, { ...LIVE, tokenImplementations: [a(0x1ec7), a(7)], tokenImplementationCodeHashes: [h(4), h(7)] }), ["token_code_changed"]);
  assert.deepEqual(kinds(CARD, { ...LIVE, implementation: a(8), implementationCodeHash: h(8) }), ["implementation_changed"]);
});

test("owner, pause and fee", () => {
  assert.deepEqual(kinds(CARD, { ...LIVE, owner: a(0xb0b) }), ["owner_changed"]);
  assert.deepEqual(kinds(CARD, { ...LIVE, owner: LIVE_NONE }), ["owner_changed"], "an owner that disappears is a change");
  assert.deepEqual(kinds(CARD, { ...LIVE, paused: true }), ["paused"]);
  assert.deepEqual(kinds(CARD, { ...LIVE, feeRaw: "3000" }), ["fee_changed"]);
});

test("reserves under a third of the peak", () => {
  assert.deepEqual(kinds(CARD, { ...LIVE, reservesRaw: ["20000000001", "1000000000000000000000"] }), []);
  assert.deepEqual(kinds(CARD, { ...LIVE, reservesRaw: ["19999999999", "1000000000000000000000"] }), ["reserve_below_band"]);
  const banded: PoolCard = { ...CARD, baseline: { ...CARD.baseline, reserveLowRaw: ["50000000000", "1"], samples: 5 } };
  assert.deepEqual(kinds(banded, { ...LIVE, reservesRaw: ["49999999999", "1000000000000000000000"] }), ["reserve_below_band"]);
  assert.deepEqual(kinds({ ...banded, baseline: { ...banded.baseline, samples: 4 } }, { ...LIVE, reservesRaw: ["49999999999", "1000000000000000000000"] }), []);
});

test("round trip loss up: 50bp over the card, or 300bp at all; a reverted sell", () => {
  assert.deepEqual(kinds(CARD, LIVE, NOW, { lossBps: 58, sellReverted: false }), []);
  assert.deepEqual(kinds(CARD, LIVE, NOW, { lossBps: 59, sellReverted: false }), ["round_trip_loss_up"]);
  const noBaseline: PoolCard = { ...CARD, baseline: { ...CARD.baseline, roundTripLossBps: null } };
  assert.deepEqual(kinds(noBaseline, LIVE, NOW, { lossBps: 299, sellReverted: false }), []);
  assert.deepEqual(kinds(noBaseline, LIVE, NOW, { lossBps: 300, sellReverted: false }), ["round_trip_loss_up"]);
  assert.deepEqual(kinds(CARD, LIVE, NOW, { lossBps: null, sellReverted: true }), ["sell_reverted"]);
});

test("stale: an old card, a card from the future, a node behind, an unread field", () => {
  assert.deepEqual(kinds(CARD, LIVE, CARD.checkedAtMs + 26 * HOUR), []);
  assert.deepEqual(kinds(CARD, LIVE, CARD.checkedAtMs + 26 * HOUR + 1), ["stale"]);
  assert.deepEqual(kinds({ ...CARD, checkedAtMs: NOW + 5 * 60_000 + 1 }, LIVE), ["stale"]);
  assert.deepEqual(kinds(CARD, { ...LIVE, block: 999 }), ["stale"]);
  const unread = diffPoolCard(CARD, { ...LIVE, codeHash: null, feeRaw: null }, NOW);
  assert.deepEqual(unread, [{ kind: "stale", before: String(CARD.checkedAtMs), after: "unread:code_hash,fee_raw" }], "an unread field is never a change");
});

test("code fingerprints against the card", () => {
  assert.equal(codeHashMatchesCard(LIVE, CARD), true);
  assert.equal(codeHashMatchesCard({ ...LIVE, codeHash: h(9) }, CARD), false);
  assert.equal(codeHashMatchesCard({ ...LIVE, implementation: a(8) }, CARD), false, "a card null (not a proxy) against an address");
  assert.equal(codeHashMatchesCard({ ...LIVE, tokenImplementations: [LIVE_NONE, LIVE_NONE] }, CARD), false);
  assert.equal(codeHashMatchesCard({ ...LIVE, tokenCodeHashes: [h(2), null] }, CARD), null);
});

test("v3 round trip fee share", () => {
  assert.equal(v3RoundTripFeeBps("500"), 9);
  assert.equal(v3RoundTripFeeBps("3000"), 59);
  assert.equal(v3RoundTripFeeBps("10000"), 199);
  assert.equal(v3RoundTripFeeBps("1000000"), null);
  assert.equal(v3RoundTripFeeBps("05"), null);
  assert.equal(v3RoundTripFeeBps(LIVE_NONE), null);
});

// ── Round trip probe ───────────────────────────────────────────────────────────────────────────────────────────

test("the probe's selector is roundTrip(address,address,address,uint24,uint256)", () => {
  const signature = Buffer.from("roundTrip(address,address,address,uint24,uint256)").toString("hex");
  assert.equal(ROUND_TRIP_SELECTOR, keccak(`0x${signature}`).slice(0, 10));
});

test("round trip amounts are 0.1%, 1% and 5% of the wrapped coin in the pool", () => {
  assert.deepEqual(roundTripAmounts(LIVE, 1), { small: 10n ** 18n, mid: 10n ** 19n, large: 5n * 10n ** 19n });
  assert.deepEqual(roundTripAmounts({ reservesRaw: ["1", "999"] }, 1), { small: null, mid: 9n, large: 49n });
  assert.deepEqual(roundTripAmounts({ reservesRaw: null }, 1), { small: null, mid: null, large: null });
});

test("probe answers: ok, nothing arrived, sell or approve reverted, buy reverted, malformed", () => {
  const result = (status: number, bought: bigint, soldBack: bigint): Hex => `0x${word(BigInt(status))}${word(bought)}${word(soldBack)}`;
  assert.deepEqual(probeFromResult("mid", 10_000n, result(0, 500n, 9_990n)), {
    size: "mid",
    amountIn: 10_000n,
    status: "ok",
    bought: 500n,
    soldBack: 9_990n,
    lossBps: 10,
    sellReverted: false,
  });
  assert.equal(probeFromResult("mid", 10_000n, result(2, 0n, 0n)).lossBps, 10_000);
  assert.equal(probeFromResult("mid", 10_000n, result(3, 5n, 0n)).sellReverted, true);
  assert.equal(probeFromResult("mid", 10_000n, result(4, 5n, 0n)).sellReverted, true);
  assert.equal(probeFromResult("mid", 10_000n, result(1, 0n, 0n)).status, "buy_reverted");
  assert.equal(probeFromResult("mid", 10_000n, result(1, 0n, 0n)).lossBps, null);
  assert.equal(probeFromResult("mid", 10_000n, result(9, 0n, 0n)).status, "not_measurable");
  assert.equal(probeFromResult("mid", 10_000n, null).status, "not_measurable");
  assert.equal(probeFromResult("mid", 10_000n, "0x00").status, "not_measurable");
});

test("the change detector sees any revert and the worst loss; an opening needs all three sizes", () => {
  const partial = [probe("small", 9, false), probe("mid", null, null), probe("large", 40, false)];
  assert.deepEqual(roundTripReadingFrom(partial), { lossBps: 40, sellReverted: false });
  assert.deepEqual(openingRoundTripFrom(partial), { lossBps: null, sellReverted: null });
  const reverted = [probe("small", 9, false), probe("mid", null, true), probe("large", 9, false)];
  assert.deepEqual(openingRoundTripFrom(reverted), { lossBps: null, sellReverted: true });
  assert.deepEqual(openingRoundTripFrom(CLEAN_PROBES), { lossBps: 9, sellReverted: false });
});

test("the probe runs as one eth_call per size, with the probe code, a balance and a real gas price", async () => {
  const calls: unknown[][] = [];
  const rpc: JsonRpc = async (method, params) => {
    assert.equal(method, "eth_call");
    calls.push([...params]);
    const amount = BigInt(`0x${(params[0] as { data: string }).data.slice(-64)}`);
    if (amount === 5n * 10n ** 19n) throw new CallReverted("eth_call: execution reverted");
    return `0x${word(0n)}${word(1n)}${word(amount - amount / 1000n)}`;
  };
  const target = probeTargetFor(CARD)!;
  assert.deepEqual(target, { pool: POOL, router: X_LAYER_V3.swapRouter02, wrapped: X_LAYER_V3.wokb, token: USDT0, wrappedIndex: 1 });
  const probes = await runRoundTrips(rpc, keccak, target, LIVE, 1_100, NONCE);
  assert.deepEqual(
    probes.map((p) => [p.size, p.status, p.lossBps]),
    [
      ["small", "ok", 10],
      ["mid", "ok", 10],
      ["large", "not_measurable", null],
    ],
  );
  assert.equal(calls.length, 3);
  const [call, block, overrides] = calls[0] as [Record<string, string>, string, Record<string, { code?: string; balance: string }>];
  const probeAddress = freshProbeAddress(keccak, POOL, 1_100, "probe", NONCE);
  const from = freshProbeAddress(keccak, POOL, 1_100, "fresh", NONCE);
  assert.notEqual(probeAddress, from);
  assert.equal(block, "0x44c");
  assert.equal(call.to, probeAddress);
  assert.equal(call.from, from);
  assert.equal(BigInt(call.gasPrice!), PROBE_GAS_PRICE_WEI);
  // Both legs share this limit; a buy that walks empty ticks to the highest price uses about 2.7M (contracts/test-fork).
  assert.equal(BigInt(call.gas!), PROBE_CALL_GAS);
  assert.equal(PROBE_CALL_GAS, 10_000_000n);
  assert.equal(call.data!.slice(0, 10), ROUND_TRIP_SELECTOR);
  assert.equal(overrides[probeAddress]!.code, ROUND_TRIP_PROBE_RUNTIME);
  assert.equal(BigInt(overrides[probeAddress]!.balance), 10n ** 18n + 10n ** 18n);
  assert.ok(BigInt(overrides[from]!.balance) > 0n);
});

test("the probe's addresses change with the nonce, so a token cannot work them out from pool and block", () => {
  const first = newProbeNonce();
  const second = newProbeNonce();
  assert.match(first, /^[0-9a-f]{32}$/u);
  assert.notEqual(first, second);
  assert.equal(freshProbeAddress(keccak, POOL, 1_100, "probe", NONCE), freshProbeAddress(keccak, POOL.toUpperCase(), 1_100, "probe", NONCE), "replayable");
  assert.notEqual(freshProbeAddress(keccak, POOL, 1_100, "probe", first), freshProbeAddress(keccak, POOL, 1_100, "probe", second));
  assert.throws(() => freshProbeAddress(keccak, POOL, 1_100, "probe", "abc"), /nonce/u);
  assert.throws(() => freshProbeAddress(keccak, POOL, 1_100, "probe", NONCE.toUpperCase()), /nonce/u);
});

// ── Reading a pool ──────────────────────────────────────────────────────────────────────────────────────────────

/** A chain holding CARD's pool, answering by method and arguments. */
function fakeChain(overrides: { factoryOf?: Address; owner?: Address; feeReverts?: boolean; brokenCall?: boolean } = {}): JsonRpc {
  const code: Record<string, string> = { [POOL]: "0x6001", [USDT0]: "0x6002", [X_LAYER_V3.wokb]: "0x6003", [a(0x1ec7)]: "0x6004" };
  return async (method, params) => {
    if (method === "eth_getCode") return code[(params[0] as string).toLowerCase()] ?? "0x";
    if (method === "eth_getStorageAt") {
      const [address, slot] = params as [string, string];
      if (address === USDT0 && slot === EIP1967_IMPLEMENTATION_SLOT) return `0x${word(BigInt(a(0x1ec7)))}`;
      assert.ok(slot === EIP1967_IMPLEMENTATION_SLOT || slot === EIP1967_BEACON_SLOT);
      assert.notEqual(address, X_LAYER_V3.wokb, "the wrapped coin's slots are not read");
      return `0x${word(0n)}`;
    }
    assert.equal(method, "eth_call");
    const { to, data } = params[0] as { to: string; data: string };
    if (overrides.brokenCall) throw new RpcUnavailable("eth_call: HTTP 502");
    if (to === POOL && data === "0xc45a0155") return `0x${word(BigInt(overrides.factoryOf ?? X_LAYER_V3.factory))}`;
    if (to === POOL && data === "0xddca3f43") {
      if (overrides.feeReverts) throw new CallReverted("eth_call: execution reverted");
      return `0x${word(500n)}`;
    }
    if (to === X_LAYER_V3.factory && data === "0x8da5cb5b") return `0x${word(BigInt(overrides.owner ?? a(0x6a88)))}`;
    if (data.startsWith("0x70a08231")) return `0x${word(to === USDT0 ? 55_000_000_000n : 10n ** 21n)}`;
    throw new Error(`unexpected call ${to} ${data}`);
  };
}

const TARGET = { pool: POOL, tokens: CARD.tokens, factory: X_LAYER_V3.factory, wrapped: X_LAYER_V3.wokb };
const codeHashOf = (hex: Hex) => keccak(hex);

test("a v3 pool reads into the live fields", async () => {
  const live = await readV3Pool(fakeChain(), keccak, TARGET, 1_100);
  assert.deepEqual(live, {
    block: 1_100,
    codeHash: codeHashOf("0x6001"),
    tokenCodeHashes: [codeHashOf("0x6002"), codeHashOf("0x6003")],
    tokenImplementations: [a(0x1ec7), LIVE_NONE],
    tokenImplementationCodeHashes: [codeHashOf("0x6004"), LIVE_NONE],
    owner: a(0x6a88),
    paused: LIVE_NONE,
    feeRaw: "500",
    implementation: LIVE_NONE,
    implementationCodeHash: LIVE_NONE,
    reservesRaw: ["55000000000", "1000000000000000000000"],
  });
});

test("owner: a burn address is none, another factory is not read; a reverted fee is not read; a broken RPC throws", async () => {
  assert.equal((await readV3Pool(fakeChain({ owner: "0x000000000000000000000000000000000000dEaD" as Address }), keccak, TARGET, 1)).owner, LIVE_NONE);
  assert.equal((await readV3Pool(fakeChain({ factoryOf: a(0xfac) }), keccak, TARGET, 1)).owner, null);
  assert.equal((await readV3Pool(fakeChain({ feeReverts: true }), keccak, TARGET, 1)).feeRaw, null);
  await assert.rejects(readV3Pool(fakeChain({ brokenCall: true }), keccak, TARGET, 1), RpcUnavailable);
});

test("the JSON-RPC client tells a revert from a chain it could not read", async () => {
  const answer = (body: unknown, ok = true) => httpJsonRpc("http://rpc", async () => ({ ok, status: ok ? 200 : 502, json: async () => body }));
  await assert.rejects(answer({ error: { code: 3, message: "execution reverted" } })("eth_call", []), CallReverted);
  await assert.rejects(answer({ error: { code: -32000, message: "header not found" } })("eth_call", []), RpcUnavailable);
  await assert.rejects(answer({}, false)("eth_call", []), RpcUnavailable);
  await assert.rejects(answer({ result: null })("eth_call", []), RpcUnavailable);
  await assert.rejects(httpJsonRpc("http://rpc", async () => Promise.reject(new Error("offline")))("eth_call", []), RpcUnavailable);
  assert.equal(await answer({ result: "0x01" })("eth_call", []), "0x01");
});

// ── Pins and judgment ──────────────────────────────────────────────────────────────────────────────────────────

const circuit = buildJudgmentCircuit();
const circuitJudge = (input: ReturnType<typeof liveJudgmentInput>["input"]) => decodeOutput(evaluate(circuit, encodeInput(input)));

function judged(card: PoolCard, live: PoolLiveReading, probes: readonly RoundTripProbe[], extra: { blocks?: typeof NO_OPERATOR_BLOCKS; amountRaw?: bigint } = {}) {
  const built = liveJudgmentInput({ card, live, probes, nowMs: NOW, blocks: extra.blocks ?? NO_OPERATOR_BLOCKS, amountRaw: extra.amountRaw ?? 1_000_000n });
  const rule = judge(built.input);
  assert.deepEqual(circuitJudge(built.input), rule, "the circuit agrees with the rule on these pins");
  return { ...built, judgment: rule, hold: holdReason(rule), platform: platformHold({ live, numbers: built.numbers }, rule) };
}

test("the seeded pool as it reads today: unknown, deep lane, no hold, every probe pin on", () => {
  const { input, judgment, hold, numbers } = judged(CARD, LIVE, CLEAN_PROBES);
  assert.deepEqual(input.probe, { lossUnderReflexLine: true, hiddenLossWithinOpenLimit: true, sellNotReverted: true, codeHashMatches: true });
  assert.equal(input.tokenPermissionsClear, false);
  assert.equal(input.decision, null);
  assert.equal(input.family, "uniswap_v3");
  assert.equal(input.cardFresh, true);
  assert.equal(input.amountWithinCap, false, "a new card's cap is 0");
  assert.deepEqual(numbers, {
    roundTrip: { lossBps: 9, sellReverted: false },
    opening: { lossBps: 9, sellReverted: false },
    roundTripFeeBps: 9,
    hiddenLossBps: 0,
    codeHashMatches: true,
  });
  assert.deepEqual(judgment, { stage: "unknown", lane: "deep" });
  assert.equal(hold, null);
  assert.equal(judged(CARD, LIVE, CLEAN_PROBES).platform, null);
});

test("a code change blocks the next stage and the platform holds", () => {
  const { judgment, hold } = judged(CARD, { ...LIVE, tokenImplementations: [a(0xbad), LIVE_NONE] }, CLEAN_PROBES);
  assert.deepEqual(judgment, { stage: "blocked", lane: "deep" });
  assert.equal(hold, "next_stage_blocked");
});

test("a reverted sell closes the lane", () => {
  const { judgment, hold } = judged(CARD, LIVE, [probe("small", 9, false), probe("mid", null, true), probe("large", 9, false)]);
  assert.deepEqual(judgment, { stage: "blocked", lane: "closed" });
  assert.equal(hold, "lane_closed");
});

test("an operator block on the pool, a token or the code family closes the lane", () => {
  for (const blocks of [
    { ...NO_OPERATOR_BLOCKS, pools: [POOL] },
    { ...NO_OPERATOR_BLOCKS, tokens: [USDT0] },
    { ...NO_OPERATOR_BLOCKS, codeFamilies: [codeFamilyKey(CARD)] },
  ]) {
    assert.equal(operatorBlocked(CARD, blocks), true);
    const { judgment, hold } = judged(CARD, LIVE, CLEAN_PROBES, { blocks });
    assert.deepEqual(judgment, { stage: "unknown", lane: "closed" });
    assert.equal(hold, "lane_closed");
  }
  assert.match(codeFamilyKey(CARD), /^uniswap_v3:0x0{63}1:none:0x0{63}2\/0x0{63}4,0x0{63}3\/none$/u);
});

test("a high loss restricts and an unread field is only stale: the circuit holds neither", () => {
  const lossy = judged(CARD, LIVE, [probe("small", 9, false), probe("mid", 9, false), probe("large", 320, false)]);
  assert.deepEqual(lossy.judgment, { stage: "unknown", lane: "deep" }, "unknown is already tighter than restricted");
  assert.equal(lossy.input.probe.lossUnderReflexLine, false);
  const trusted = judged({ ...CARD, trust: "trusted", capMultiplier: 1 }, LIVE, [probe("small", 9, false), probe("mid", 9, false), probe("large", 320, false)]);
  assert.deepEqual(trusted.judgment, { stage: "restricted", lane: "standard" });
  const unread = judged({ ...CARD, trust: "trusted", capMultiplier: 1 }, { ...LIVE, owner: null }, CLEAN_PROBES);
  assert.deepEqual([...unread.input.changes], ["stale"]);
  assert.deepEqual(unread.judgment, { stage: "trusted", lane: "standard" });
  assert.equal(unread.hold, null);
  assert.equal(trusted.platform, null);
});

test("the platform also holds what the rule lets through: a field not read, a round trip not measured", () => {
  const trusted: PoolCard = { ...CARD, trust: "trusted", capMultiplier: 1 };
  // A token moved behind a beacon reads as unread (read.ts), which the rule takes as stale only.
  const beacon = judged(trusted, { ...LIVE, tokenImplementations: [null, LIVE_NONE], tokenImplementationCodeHashes: [null, LIVE_NONE] }, CLEAN_PROBES);
  assert.deepEqual(beacon.judgment, { stage: "trusted", lane: "standard" });
  assert.equal(beacon.hold, null);
  assert.equal(beacon.platform, "not_read");
  // Every buy reverted: no change is raised and the lane stays fast.
  const unmeasured = [probe("small", null, null), probe("mid", null, null), probe("large", null, null)];
  const silent = judged(trusted, LIVE, unmeasured, { amountRaw: 1_000_000n });
  assert.deepEqual([...silent.input.changes], []);
  assert.deepEqual(silent.judgment, { stage: "trusted", lane: "fast" });
  assert.equal(silent.platform, "round_trip_unmeasured");
  assert.equal(judged(trusted, LIVE, [probe("small", 9, false), probe("mid", 9, false), probe("large", null, null)]).platform, "round_trip_unmeasured");
  // The circuit's own hold comes first.
  assert.equal(judged(CARD, LIVE, [probe("small", 9, false), probe("mid", null, true), probe("large", 9, false)]).platform, "lane_closed");
});

test("patrol --write writes a card only from a step read in full that the circuit judged as the rule did", () => {
  assert.equal(cardWriteRefusal(null), null);
  // A closed lane or a blocked stage is the rule's stage for the card, written as the server's patrol writes it.
  assert.equal(cardWriteRefusal("lane_closed"), null);
  assert.equal(cardWriteRefusal("next_stage_blocked"), null);
  assert.match(cardWriteRefusal("circuit_differs") ?? "", /differs/u);
  assert.match(cardWriteRefusal("not_read") ?? "", /could not be read/u);
  assert.match(cardWriteRefusal("round_trip_unmeasured") ?? "", /not all measured/u);
});

test("a probation card's cap: 20 USD₮0 × 0.32 lets 6.4 through, not 6.41", () => {
  const card: PoolCard = { ...CARD, trust: "probation", capMultiplier: 0.32 };
  assert.equal(judged(card, LIVE, CLEAN_PROBES, { amountRaw: 6_400_000n }).input.amountWithinCap, true);
  assert.equal(judged(card, LIVE, CLEAN_PROBES, { amountRaw: 6_410_000n }).input.amountWithinCap, false);
  assert.deepEqual(judged(card, LIVE, CLEAN_PROBES, { amountRaw: 6_400_000n }).judgment, { stage: "probation", lane: "fast" });
});

test("one patrol step reads, probes and judges at the block it was given", async () => {
  const chain = fakeChain();
  const rpc: JsonRpc = async (method, params) => {
    if (method === "eth_call" && (params[0] as { to: string }).to === freshProbeAddress(keccak, POOL, 1_100, "probe", NONCE)) {
      const amount = BigInt(`0x${(params[0] as { data: string }).data.slice(-64)}`);
      return `0x${word(0n)}${word(1n)}${word(amount - (amount * 9n) / 10_000n)}`;
    }
    return chain(method, params);
  };
  const card: PoolCard = {
    ...CARD,
    codeHash: codeHashOf("0x6001"),
    tokenCodeHashes: [codeHashOf("0x6002"), codeHashOf("0x6003")],
    tokenImplementationCodeHashes: [codeHashOf("0x6004"), null],
  };
  const step = await patrolPool(rpc, keccak, card, { nowMs: NOW, blocks: NO_OPERATOR_BLOCKS, amountRaw: 1_000_000n, block: 1_100, probeNonce: NONCE });
  assert.equal(step.block, 1_100);
  assert.equal(step.probeNonce, NONCE);
  assert.deepEqual(step.changes, []);
  assert.deepEqual(step.probes.map((p) => p.lossBps), [9, 9, 9]);
  assert.deepEqual(step.judgment, { stage: "unknown", lane: "deep" });
});
