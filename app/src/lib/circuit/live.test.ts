import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, hexToBytes, keccak256, toHex, type Hex, type PublicClient } from "viem";
import { xLayer } from "viem/chains";
import type { Route } from "next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CircuitLine } from "@/components/circuit/circuit-line";
import { OUTPUT_COUNT, packPins, unpackPins } from "@despell-lab/xlayer/src/bits.ts";
import { LIVE_NONE, type PoolCard, type PoolLiveReading } from "@despell-lab/xlayer/src/patrol/card.ts";
import { liveJudgmentInput, NO_OPERATOR_BLOCKS, X_LAYER_V3 } from "@despell-lab/xlayer/src/patrol/live.ts";
import { ROUND_TRIP_SELECTOR, type RoundTripProbe } from "@despell-lab/xlayer/src/patrol/probe.ts";
import { EIP1967_IMPLEMENTATION_SLOT } from "@despell-lab/xlayer/src/patrol/read.ts";
import { CallReverted, RpcUnavailable, type JsonRpc } from "@despell-lab/xlayer/src/patrol/rpc.ts";
import { judge, type Judgment } from "@despell-lab/xlayer/src/rule.ts";
import { canSign } from "@/components/sign-card/sign-card";
import { X_LAYER_SWAP } from "@/lib/swap/chains";
import { CIRCUIT, evaluateLocally, type CircuitDeployment } from "./circuit";
import {
  checkFromQuery,
  checkFromReading,
  circuitGate,
  circuitLine,
  HOLD_TITLE,
  liveMark,
  MISMATCH_TITLE,
  newestFailure,
  REFUSED_TITLE,
  rejudgeOffered,
  UNREACHABLE_TITLE,
  type QueryState,
} from "./check";
import { fallbackRpc, livePoolFor, OPERATOR_BLOCKS, readLive, SEEDED_POOL, type LivePool, type LiveReading } from "./live-judgment";
import { changeText, liveReasons } from "./live-pins";
import { inputRows } from "./pins";
import { CIRCUIT_ABI } from "./xlayer-eval";

const DEPLOYMENT: CircuitDeployment = { processor: "0x1111111111111111111111111111111111111111", circuitId: 7n };
const CARD = SEEDED_POOL.card;
const NOW = CARD.checkedAtMs + 60 * 60_000;
const ONE = 1_000_000n;

/** A reading of the pool exactly as its card has it. */
function liveAsCard(card: PoolCard): PoolLiveReading {
  return {
    block: card.checkedBlock + 3_600,
    codeHash: card.codeHash,
    tokenCodeHashes: card.tokenCodeHashes,
    tokenImplementations: [card.tokenImplementations[0] ?? LIVE_NONE, card.tokenImplementations[1] ?? LIVE_NONE], // secret-scan: allow (card addresses)
    tokenImplementationCodeHashes: [card.tokenImplementationCodeHashes[0] ?? LIVE_NONE, card.tokenImplementationCodeHashes[1] ?? LIVE_NONE], // secret-scan: allow (card code hashes)
    owner: card.authority.owner ?? LIVE_NONE,
    paused: LIVE_NONE,
    feeRaw: card.authority.feeRaw ?? LIVE_NONE,
    implementation: card.authority.implementation ?? LIVE_NONE,
    implementationCodeHash: card.authority.implementationCodeHash ?? LIVE_NONE,
    reservesRaw: card.baseline.lastReservesRaw,
  };
}

const probe = (size: RoundTripProbe["size"], lossBps: number | null, sellReverted: boolean | null): RoundTripProbe => ({
  size,
  amountIn: 10n ** 18n,
  status: sellReverted === true ? "sell_reverted" : lossBps === null ? "buy_reverted" : "ok",
  bought: null,
  soldBack: lossBps === null ? null : 10n ** 18n - (10n ** 18n * BigInt(lossBps)) / 10_000n,
  lossBps,
  sellReverted,
});
const CLEAN = [probe("small", 9, false), probe("mid", 9, false), probe("large", 9, false)];

/** A finished live reading, with the circuit answering `circuit` (the rule's own judgment by default). */
function reading(
  over: { card?: PoolCard; live?: Partial<PoolLiveReading>; probes?: readonly RoundTripProbe[]; circuit?: Judgment | "refused"; amountRaw?: bigint } = {},
): LiveReading {
  const card = over.card ?? CARD;
  const live = { ...liveAsCard(card), ...over.live };
  const probes = over.probes ?? CLEAN;
  const amountRaw = over.amountRaw ?? ONE;
  const built = liveJudgmentInput({ card, live, probes, nowMs: NOW, blocks: NO_OPERATOR_BLOCKS, amountRaw });
  const step = { ...built, block: live.block, live, probes, probeNonce: "0".repeat(32), judgment: judge(built.input) };
  const circuit =
    over.circuit === "refused"
      ? { kind: "refused" as const, problem: "wrong-circuit" as const, reason: "circuit #7's netlist is not the committed one" }
      : { kind: "answered" as const, judgment: over.circuit ?? step.judgment, block: BigInt(live.block + 1) };
  return { step, circuit, nowMs: NOW, amountRaw };
}

describe("the seeded pool", () => {
  it("is the pool the X Layer swap card trades through, and its committed card parses", () => {
    expect(CARD.pool).toBe(X_LAYER_SWAP.pool.address.toLowerCase());
    expect(CARD.chainId).toBe(X_LAYER_SWAP.id);
    expect(CARD.tokens).toContain(X_LAYER_SWAP.tokenIn.address.toLowerCase());
    expect(CARD.tokens).toContain(X_LAYER_SWAP.wrapped.toLowerCase());
    expect(CARD.authority.feeRaw).toBe(String(X_LAYER_SWAP.pool.fee));
    expect(livePoolFor(X_LAYER_SWAP.pool.address)).toBe(SEEDED_POOL);
    expect(livePoolFor("0x0000000000000000000000000000000000000001")).toBeNull();
    expect(OPERATOR_BLOCKS).toEqual(NO_OPERATOR_BLOCKS);
  });

  it("lets a trade through as it reads on its card: unknown stage, deep lane, circuit and rule the same", () => {
    const check = checkFromReading(DEPLOYMENT, reading());
    expect(check).toMatchObject({ kind: "same", circuit: { stage: "unknown", lane: "deep" }, hold: null });
    expect(circuitGate(check)).toEqual({ state: "ok" });
    expect(circuitLine(check)).toEqual({ circuit: "Pool judgment circuit #7", status: "unknown, deep lane", tone: "ok" });
    expect(liveMark(check)).toBe(`live · X Layer block ${CARD.checkedBlock + 3_600}`);
  });
});

describe("the gate holds", () => {
  it("when the circuit blocks the pool's next stage: a token's implementation changed", () => {
    const check = checkFromReading(DEPLOYMENT, reading({ live: { tokenImplementations: ["0x00000000000000000000000000000000000000ba", LIVE_NONE] } }));
    expect(check).toMatchObject({ kind: "same", hold: "next_stage_blocked" });
    const gate = circuitGate(check);
    expect(gate).toMatchObject({ state: "hold", title: HOLD_TITLE.next_stage_blocked });
    expect(gate.state === "hold" && gate.items).toContain("token_code_changed");
    expect(circuitLine(check)).toMatchObject({ status: "holds: blocked", tone: "stop" });
  });

  it("when the circuit closes the lane: a sell reverted", () => {
    const check = checkFromReading(DEPLOYMENT, reading({ probes: [probe("small", 9, false), probe("mid", null, true), probe("large", 9, false)] }));
    expect(check).toMatchObject({ kind: "same", circuit: { stage: "blocked", lane: "closed" }, hold: "lane_closed" });
    expect(circuitGate(check)).toMatchObject({ state: "hold", title: HOLD_TITLE.lane_closed });
  });

  it("when a field was not read, though the rule only calls it stale", () => {
    const trusted: PoolCard = { ...CARD, trust: "trusted", capMultiplier: 1 };
    const r = reading({ card: trusted, live: { owner: null } });
    expect(r.step.judgment).toEqual({ stage: "trusted", lane: "standard" });
    const check = checkFromReading(DEPLOYMENT, r);
    expect(circuitGate(check)).toEqual({ state: "hold", title: HOLD_TITLE.not_read, items: "· unread: owner" });
  });

  it("when the round trips were not all measured, though the rule raises nothing", () => {
    const trusted: PoolCard = { ...CARD, trust: "trusted", capMultiplier: 1 };
    const r = reading({ card: trusted, probes: [probe("small", null, null), probe("mid", null, null), probe("large", null, null)] });
    expect(r.step.changes).toEqual([]);
    expect(r.step.judgment).toEqual({ stage: "trusted", lane: "fast" });
    expect(circuitGate(checkFromReading(DEPLOYMENT, r))).toEqual({
      state: "hold",
      title: HOLD_TITLE.round_trip_unmeasured,
      items: "· small buy_reverted, mid buy_reverted, large buy_reverted",
    });
  });

  it("when the circuit's judgment differs from the rule's", () => {
    const check = checkFromReading(DEPLOYMENT, reading({ circuit: { stage: "probation", lane: "fast" } }));
    expect(check.kind).toBe("differs");
    expect(circuitGate(check)).toEqual({ state: "hold", title: MISMATCH_TITLE, items: "· rule: unknown, deep lane · circuit: probation, fast lane" });
    expect(circuitLine(check)).toMatchObject({ status: "differs from the rule", tone: "stop" });
  });

  it("when X Layer says the circuit is not this netlist", () => {
    const check = checkFromReading(DEPLOYMENT, reading({ circuit: "refused" }));
    expect(circuitGate(check)).toMatchObject({ state: "hold", title: REFUSED_TITLE["wrong-circuit"] });
    expect(circuitLine(check)).toMatchObject({ status: "wrong circuit", tone: "stop" });
  });

  it("when X Layer cannot be reached: nothing is judged, so nothing is signed", () => {
    const check = { kind: "unreachable" as const, deployment: DEPLOYMENT, reason: "eth_blockNumber: HTTP 429" };
    expect(circuitGate(check)).toEqual({ state: "hold", title: UNREACHABLE_TITLE, items: "· eth_blockNumber: HTTP 429" });
    expect(circuitLine(check)).toMatchObject({ status: "X Layer not reached", tone: "stop" });
    expect(liveMark(check)).toBeNull();
  });

  it("and the card cannot be signed while it holds, whatever else passed", () => {
    const props = {
      sends: { amount: "−1", token: "USD₮0" },
      receives: { amount: "+0.006", token: "OKB" },
      check: { tone: "stop" as const, title: UNREACHABLE_TITLE },
      sign: { simulation: "passed" as const, onSign: () => {} },
    };
    expect(canSign(props)).toBe(false);
  });
});

describe("checkFromQuery", () => {
  const q = (over: Partial<QueryState>): QueryState => ({ rejudging: false, data: undefined, dataUpdatedAt: 0, failure: null, failureUpdatedAt: 0, ...over });

  it("is pending while the pool is being judged, including a re-judge", () => {
    expect(circuitGate(checkFromQuery(DEPLOYMENT, q({})).check)).toEqual({ state: "pending", label: "the live pool judgment" });
    expect(checkFromQuery(DEPLOYMENT, q({ rejudging: true, data: reading(), dataUpdatedAt: 5 })).check.kind).toBe("checking");
  });

  it("takes the newest outcome: a failure after a reading holds, and is marked as a failed re-judge", () => {
    const failed = checkFromQuery(DEPLOYMENT, q({ data: reading(), dataUpdatedAt: 100, failure: "timeout", failureUpdatedAt: 200 }));
    expect(failed).toEqual({ check: { kind: "unreachable", deployment: DEPLOYMENT, reason: "timeout" }, rejudgeFailed: true });
    expect(circuitGate(failed.check).state).toBe("hold");
    expect(checkFromQuery(DEPLOYMENT, q({ data: reading(), dataUpdatedAt: 300, failure: "timeout", failureUpdatedAt: 200 })).check.kind).toBe("same");
    expect(checkFromQuery(DEPLOYMENT, q({ failure: "timeout", failureUpdatedAt: 1 })).rejudgeFailed).toBe(false);
  });

  it("counts a failed re-judge right before a transaction as the newest failure, until a later reading", () => {
    const query = { reason: "eth_call: HTTP 502", at: 150 };
    const beforeTx = { reason: "eth_blockNumber: timeout", at: 400 };
    expect(newestFailure(null, null)).toBeNull();
    expect(newestFailure(query, null)).toBe(query);
    expect(newestFailure(query, beforeTx)).toBe(beforeTx);
    expect(newestFailure(beforeTx, query)).toBe(beforeTx);
    const failure = newestFailure(null, beforeTx)!;
    // The page's line follows the card: the reading at 300 is older than the failed re-judge at 400.
    const shown = checkFromQuery(DEPLOYMENT, q({ data: reading(), dataUpdatedAt: 300, failure: failure.reason, failureUpdatedAt: failure.at }));
    expect(shown).toEqual({ check: { kind: "unreachable", deployment: DEPLOYMENT, reason: "eth_blockNumber: timeout" }, rejudgeFailed: true });
    expect(circuitLine(shown.check).status).toBe("X Layer not reached");
    expect(checkFromQuery(DEPLOYMENT, q({ data: reading(), dataUpdatedAt: 500, failure: failure.reason, failureUpdatedAt: failure.at })).check.kind).toBe("same");
  });
});

describe("fallbackRpc", () => {
  it("moves on only when an RPC was not read; a revert is an answer", async () => {
    const calls: string[] = [];
    const down: JsonRpc = async () => {
      calls.push("down");
      throw new RpcUnavailable("HTTP 502");
    };
    const up: JsonRpc = async () => {
      calls.push("up");
      return "0x1";
    };
    const reverts: JsonRpc = async () => {
      calls.push("reverts");
      throw new CallReverted("execution reverted");
    };
    await expect(fallbackRpc([down, up])("eth_blockNumber", [])).resolves.toBe("0x1");
    await expect(fallbackRpc([reverts, up])("eth_call", [])).rejects.toBeInstanceOf(CallReverted);
    await expect(fallbackRpc([down, down])("eth_call", [])).rejects.toBeInstanceOf(RpcUnavailable);
    expect(calls).toEqual(["down", "up", "reverts", "down", "down"]);
  });
});

describe("the live pins page", () => {
  it("says where every input pin came from", () => {
    const rows = inputRows(evaluateLocally(reading().step.input).vector, liveReasons(SEEDED_POOL, reading()));
    expect(rows).toHaveLength(23);
    for (const row of rows) expect(row.read, row.name).toMatch(/\S/u);
    const by = Object.fromEntries(rows.map((r) => [r.name, r.read]));
    expect(by.loss_under_reflex_line).toBe("worst of three round trips 9bp, line 300bp");
    expect(by.hidden_loss_within_open_limit).toBe("9bp − fee share 9bp = 0bp, limit 100bp");
    expect(by.amount_within_cap).toBe("1 USD₮0 against a cap of 0 (20 × 0)");
    expect(by.card_fresh).toBe("card checked 60 min ago; fresh for 26 h");
    expect(by.code_changed).toBe("not raised");
  });

  it("cuts a raised change's addresses short in the table, while the reading keeps them whole", () => {
    const upgraded = reading({ live: { tokenImplementations: ["0x00000000000000000000000000000000000c0de1", LIVE_NONE] } });
    const by = Object.fromEntries(inputRows(evaluateLocally(upgraded.step.input).vector, liveReasons(SEEDED_POOL, upgraded)).map((r) => [r.name, r.read]));
    expect(by.token_code_changed).toBe("token0_implementation:0x1ec7…b6a3 → token0_implementation:0x0000…0de1");
    expect(upgraded.step.changes.find((c) => c.kind === "token_code_changed")?.after).toBe("token0_implementation:0x00000000000000000000000000000000000c0de1");
  });

  it("shows a stale card's time and now as UTC times, not milliseconds", () => {
    const checkedAtMs = NOW - 27 * 3_600_000;
    const pool: LivePool = { ...SEEDED_POOL, card: { ...CARD, checkedAtMs } };
    const old = reading({ card: pool.card });
    const stale = old.step.changes.find((c) => c.kind === "stale");
    expect(stale).toEqual({ kind: "stale", before: String(checkedAtMs), after: String(NOW) });
    const utc = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").slice(0, 16)} UTC`;
    const by = Object.fromEntries(inputRows(evaluateLocally(old.step.input).vector, liveReasons(pool, old)).map((r) => [r.name, r.read]));
    expect(by.stale).toBe(`${utc(checkedAtMs)} → ${utc(NOW)}`);
    expect(by.card_fresh).toBe("card checked 27 h ago; fresh for 26 h");
    expect(changeText({ kind: "stale", before: String(checkedAtMs), after: "unread:owner" })).toBe(`${utc(checkedAtMs)} → unread:owner`);
    expect(changeText({ kind: "stale", before: "block:77453361", after: "block:77456541" })).toBe("block:77453361 → block:77456541");
    // The rule keeps a pool at unknown on the deep lane whatever the card's age, so a stale card holds nothing here.
    expect(old.step.judgment).toEqual(reading().step.judgment);
  });
});

describe("the card's [Re-judge]", () => {
  const q = (over: Partial<QueryState>): QueryState => ({ rejudging: false, data: undefined, dataUpdatedAt: 0, failure: null, failureUpdatedAt: 0, ...over });

  it("is offered only while the card holds and is not signing", () => {
    const held = checkFromQuery(DEPLOYMENT, q({ data: reading(), dataUpdatedAt: 100, failure: "timeout", failureUpdatedAt: 200 })).check;
    expect(circuitGate(held).state).toBe("hold");
    expect(rejudgeOffered(held, false)).toBe(true);
    expect(rejudgeOffered(held, true)).toBe(false);
    expect(rejudgeOffered(checkFromReading(DEPLOYMENT, reading()), false)).toBe(false);
    expect(rejudgeOffered(checkFromQuery(DEPLOYMENT, q({})).check, false)).toBe(false);
  });

  it("is drawn on the circuit line only when the card passes it", () => {
    const check = checkFromReading(DEPLOYMENT, reading());
    const href = "/xlayer/pools/0xe3be6a0137f1b0602fc1a4841686f43b340a5082" as Route;
    expect(renderToStaticMarkup(createElement(CircuitLine, { check, href }))).not.toContain('data-action="rejudge"');
    expect(renderToStaticMarkup(createElement(CircuitLine, { check, href, onRejudge: () => {} }))).toContain('data-action="rejudge"');
  });
});

// ── One live reading end to end, against a fake X Layer ─────────────────────────────────────────────────────────

/** Codes for the pool and its tokens; a card made from them, so the fake chain reads exactly as the card. */
const CODE = { pool: "0x6001", token0: "0x6002", token1: "0x6003", impl0: "0x6004" } as const;
const FAKE: LivePool = {
  label: SEEDED_POOL.label,
  card: {
    ...CARD,
    codeHash: keccak256(CODE.pool),
    tokenCodeHashes: [keccak256(CODE.token0), keccak256(CODE.token1)],
    tokenImplementationCodeHashes: [keccak256(CODE.impl0), null],
  },
};
const word = (value: bigint | string) => BigInt(value).toString(16).padStart(64, "0");

function fakeChain(seen: { probeCalls: number }): JsonRpc {
  const [token0, token1] = FAKE.card.tokens;
  const impl0 = FAKE.card.tokenImplementations[0]!;
  const reserves = FAKE.card.baseline.lastReservesRaw!;
  const codes: Record<string, string> = { [FAKE.card.pool]: CODE.pool, [token0]: CODE.token0, [token1]: CODE.token1, [impl0]: CODE.impl0 };
  return async (method, params) => {
    if (method === "eth_blockNumber") return toHex(CARD.checkedBlock + 3_602);
    if (method === "eth_getCode") return codes[(params[0] as string).toLowerCase()] ?? "0x";
    if (method === "eth_getStorageAt") {
      const [address, slot] = params as [string, string];
      return address === token0 && slot === EIP1967_IMPLEMENTATION_SLOT ? `0x${word(impl0)}` : `0x${word(0n)}`;
    }
    if (method !== "eth_call") throw new Error(`unexpected ${method}`);
    const { to, data } = params[0] as { to: string; data: string };
    if (data.startsWith(ROUND_TRIP_SELECTOR)) {
      seen.probeCalls += 1;
      const amount = BigInt(`0x${data.slice(-64)}`);
      return `0x${word(0n)}${word(1n)}${word(amount - (amount * 9n + 9_999n) / 10_000n)}`;
    }
    if (to === FAKE.card.pool && data === "0xc45a0155") return `0x${word(X_LAYER_V3.factory)}`;
    if (to === FAKE.card.pool && data === "0xddca3f43") return `0x${word(500n)}`;
    if (to === X_LAYER_V3.factory && data === "0x8da5cb5b") return `0x${word(FAKE.card.authority.owner!)}`;
    if (data.startsWith("0x70a08231")) return `0x${word(to === token0 ? reserves[0] : reserves[1])}`;
    throw new Error(`unexpected call ${to} ${data}`);
  };
}

/** A fake processor that serves the committed netlist and evaluates it for the inputs it is sent. */
function fakeProcessor(seen: { vector?: number }): PublicClient {
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_chainId") return "0xc4";
      if (method === "eth_blockNumber") return toHex(CARD.checkedBlock + 3_603);
      if (method !== "eth_call") throw new Error(`unexpected ${method}`);
      const [call] = params as [{ data: Hex }];
      const { functionName, args } = decodeFunctionData({ abi: CIRCUIT_ABI, data: call.data });
      if (functionName === "circuitInfo") return encodeFunctionResult({ abi: CIRCUIT_ABI, functionName, result: [27n, 5n, 0n, 157n] });
      if (functionName === "netlist") return encodeFunctionResult({ abi: CIRCUIT_ABI, functionName, result: CIRCUIT.netlistHex });
      const vector = unpackPins(hexToBytes(args[1] as Hex), 27);
      seen.vector = vector;
      const input = reading({ card: FAKE.card }).step.input;
      const outputs = evaluateLocally(input).outputs;
      return encodeFunctionResult({ abi: CIRCUIT_ABI, functionName: "eval", result: toHex(packPins(outputs, OUTPUT_COUNT)) });
    },
  });
  return createPublicClient({ chain: xLayer, transport }) as PublicClient;
}

describe("readLive", () => {
  it("reads the pool two blocks behind the head, runs three round trips, and asks the circuit for the same pins", async () => {
    const chain = { probeCalls: 0 };
    const processor: { vector?: number } = {};
    const r = await readLive(FAKE, ONE, { rpc: fakeChain(chain), client: fakeProcessor(processor), deployment: DEPLOYMENT, nowMs: NOW });
    expect(r.step.block).toBe(CARD.checkedBlock + 3_600);
    expect(r.step.changes).toEqual([]);
    expect(r.step.probes.map((p) => p.lossBps)).toEqual([9, 9, 9]);
    expect(r.step.probeNonce).toMatch(/^[0-9a-f]{32}$/u);
    expect(chain.probeCalls).toBe(3);
    expect(processor.vector).toBe(evaluateLocally(r.step.input).vector);
    expect(r.circuit).toEqual({ kind: "answered", judgment: { stage: "unknown", lane: "deep" }, block: BigInt(CARD.checkedBlock + 3_603) });
    expect(checkFromReading(DEPLOYMENT, r)).toMatchObject({ kind: "same", hold: null });
  });

  it("throws when X Layer cannot be read, so the page shows it as not reached", async () => {
    const down: JsonRpc = async () => {
      throw new RpcUnavailable("eth_blockNumber: HTTP 503");
    };
    await expect(readLive(FAKE, ONE, { rpc: down, client: fakeProcessor({}), deployment: DEPLOYMENT, nowMs: NOW })).rejects.toBeInstanceOf(RpcUnavailable);
  });
});
