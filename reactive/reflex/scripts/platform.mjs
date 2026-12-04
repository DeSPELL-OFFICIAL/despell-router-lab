#!/usr/bin/env node
// The platform's record (platform-interface.md), read from the chains only. Nothing here holds a key or sends.
//
//   node scripts/platform.mjs wait-mark --guard G --pool P --change N [--timeout 300]
//       waits until PoolGuardV2 has Reactive's report of change N (or later) for the pool
//   node scripts/platform.mjs refusal --swapper S --pool P --from V --out evidence.jsonl [--expect PoolNotOpen]
//       eth_call of GuardedSwap.swapExactIn (0.0001 ETH in) at a pinned block; records the revert it gives
//   node scripts/platform.mjs preview --tester T --pool P --out evidence.jsonl [--expect FeeTooHigh]
//       eth_call of PoolTester.preview at a pinned block; records the outcome
//   node scripts/platform.mjs txs --file broadcast/<Script>.s.sol/<chain>/<function>-latest.json --step STEP
//       the transactions of one forge run as tab-separated lines for txs.tsv; fails if any of them failed
//   node scripts/platform.mjs record --addresses addresses.txt --txs txs.tsv [--evidence evidence.jsonl]
//       [--commit SHA] [--out-dir ../deployments]
//       writes platform-base-sepolia.json (addresses, settings, wiring, the visit) and
//       platform-latency-base-sepolia.json (every fee change of the pool, matched with its Reflex and its mark)
//
// --base-rpc and --lasna-rpc point it at local forks for a rehearsal. Run from reactive/reflex.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { BASE_RPC, LASNA_RPC, LOG_WINDOW, hex, pad32, sleep } from "./chain.mjs";
import { EXPLORERS, median, quantile } from "./report.mjs";

export const SCHEMA = "despell-platform/1";
export const LATENCY_SCHEMA = "despell-platform-latency/1";
export const BASE_SEPOLIA = 84532;
export const LASNA = 5318007;

/** Event topics, from `cast keccak "<signature>"`; platform.test.mjs checks each signature against the ABIs. */
export const TOPICS = {
  PoolOpened: ["0xd466fdfc505afddad2e5444ea0ab133c27a37ab7bbd2fbf0ce51d7f1baf0e2d3", "PoolOpened(bytes32,address,int24,uint160,uint24)"],
  FeeUpdated: ["0x719d34036e3cda423e88e21063081d5e8cb30c72869afe9334f8872755a3e289", "FeeUpdated(bytes32,uint64,uint24,uint24)"],
  Marked: ["0x8b588bb277a2c615e26cb8ff53c368dd053b129820afe021e8e72704ae978716", "Marked(bytes32,uint8,uint8,bytes32,uint64,uint256,bytes32)"],
  MarkKept: ["0x38df380625079d979911afe29d192aedac6e2279f66829353b3a647556cccef5", "MarkKept(bytes32,uint8,uint8,bytes32,uint64,uint256,bytes32)"],
  Reopened: ["0x7f75e8d0b69461645900d1035d006579adbbad94a0aeda02c20e77086cac1f59", "Reopened(bytes32,uint8,uint64,bool,address,bytes32)"],
  PoolTested: ["0xd635b1b8c253632575edc4b1e579f0ab08817278aad83f2f56cdda1dc0d0b1e5", "PoolTested(bytes32,address,uint64,uint24,uint256,uint256,uint256)"],
  Swapped: ["0xf11f4acdea1fbba296a66106511fcc144164a6a8024c4943bf744b92140c1cb4", "Swapped(bytes32,address,bool,uint256,uint256)"],
  ToppedUp: ["0xfe9a6e7b2babaab18f2db25566637e5d28bd70961f61871bc2caba8b44cb975a", "ToppedUp(uint256,uint256)"],
  Reflex: ["0x00a4131229559d6d6c3b65b6bbde404a6fbd613b80b9bea18c84cdcb74825773", "Reflex(bytes32,bytes32,uint8,uint64,uint24,uint24,uint256,bytes32)"],
};
const T = Object.fromEntries(Object.entries(TOPICS).map(([k, [t]]) => [k, t]));

/** Function selectors, from `cast sig "<signature>"`. */
export const SELECTORS = {
  "markOf(bytes32)": "0xac2ad061",
  "keyOf(bytes32)": "0xdf78bce2",
  "changeOf(bytes32)": "0x12940685",
  "statusOf(bytes32)": "0xc7df14e2",
  "ownerOf(bytes32)": "0x7dd56411",
  "feeOf(bytes32)": "0x430062bd",
  "preview(bytes32)": "0x31a30ea0",
  "swapExactIn((address,address,uint24,int24,address),bool,uint128,uint128,uint256)": "0x2e36209c",
  "watchFee()": "0x14ea2794",
  "stableSeconds()": "0xb833c42e",
  "maxFee()": "0x01f59d16",
  "trialUsdc()": "0x37a375fd",
  "maxLossBps()": "0x3129c275",
  "unreportedAfter()": "0x93599986",
  "refillAt()": "0x1eb504ec",
  "CALLBACK_GAS_LIMIT()": "0x33d608f1",
  "tester()": "0x8308abd4",
  "guard()": "0x7ceab3b1",
  "reflex()": "0x5138cfcf",
  "hook()": "0x7f5a7c7b",
  "owner()": "0x8da5cb5b",
  "tank()": "0xb7f01bfc",
  "_CALLBACK_SENDER()": "0x1dc18e11",
};
const S = (sig) => SELECTORS[sig];

/** Errors the record decodes, by selector. */
export const ERRORS = {
  "0x5b61d5ec": ["PoolNotOpen", ["bytes32", "uint8"]],
  "0x384ac68e": ["PoolChangeNotReported", ["bytes32", "uint64", "uint64"]],
  "0x180b8555": ["UnknownPool", ["bytes32"]],
  "0x4ea815d8": ["TestFailed", ["bytes32", "uint8", "uint64"]],
};
/** Swaps GuardedSwap refuses because the pool changed: the app's "cancelled: the pool just changed". */
export const REFUSALS = ["PoolNotOpen", "PoolChangeNotReported"];
export const OUTCOMES = [
  "Passed",
  "UnknownPool",
  "AlreadyOpen",
  "OperatorOnly",
  "NotReported",
  "NotStable",
  "FeeTooHigh",
  "NoLiquidity",
  "LossTooHigh",
  "TrialFailed",
];
export const STATUS = { 0: "open", 1: "small cap", 2: "narrowed", 3: "blocked" };
/** The refused swap's size: 0.0001 ETH in. */
export const PROBE_WEI = 10n ** 14n;

// --- ABI words ---

export function words(data) {
  const body = String(data ?? "").replace(/^0x/, "");
  const out = [];
  for (let i = 0; i + 64 <= body.length; i += 64) out.push(body.slice(i, i + 64));
  return out;
}
const uint = (w) => BigInt(`0x${w}`);
const num = (w) => Number(uint(w));
const word0x = (w) => `0x${w}`;
const addr = (w) => `0x${w.slice(24)}`.toLowerCase();
/** bytes32 holding right-padded ASCII, as PoolGuard's reasons. */
export function ascii(w) {
  const bytes = Buffer.from(w, "hex");
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString("latin1");
}
function arg(type, w) {
  if (type === "bytes32") return word0x(w);
  if (type === "uint8") return num(w);
  return uint(w).toString();
}

/** Revert data → { name, args } for the errors above, or { name: "unknown", selector }. */
export function decodeError(data) {
  const d = String(data ?? "");
  if (d.length < 10) return { name: "empty", selector: null };
  const selector = d.slice(0, 10).toLowerCase();
  const known = ERRORS[selector];
  if (!known) return { name: "unknown", selector };
  const ws = words(`0x${d.slice(10)}`);
  const [name, types] = known;
  return { name, selector, args: types.map((t, i) => arg(t, ws[i] ?? "0".repeat(64))) };
}

/** PoolGuardV2.markOf return data. */
export function decodeMark(data) {
  const w = words(data);
  return {
    status: num(w[0]),
    markedAt: num(w[1]),
    lastChangeAt: num(w[2]),
    change: num(w[3]),
    originBlock: num(w[4]),
    reason: ascii(w[5]),
    originTx: word0x(w[6]),
  };
}

/** PoolTester.preview return data (Report). */
export function decodeReport(data) {
  const w = words(data);
  return {
    outcome: OUTCOMES[num(w[0])] ?? `outcome ${num(w[0])}`,
    retryAt: num(w[1]),
    status: num(w[2]),
    fee: num(w[3]),
    change: num(w[4]),
    reported: num(w[5]),
    ethOut: uint(w[6]).toString(),
    usdcBack: uint(w[7]).toString(),
    lossBps: num(w[8]),
  };
}

/** swapExactIn calldata. `keyData` is keyOf's return data: the PoolKey's five words. */
export function swapCalldata(keyData, zeroForOne, amountIn, minOut, deadline) {
  const key = words(keyData);
  if (key.length !== 5) throw new Error("a PoolKey is five words");
  const tail = [zeroForOne ? 1n : 0n, BigInt(amountIn), BigInt(minOut), BigInt(deadline)].map((v) => v.toString(16).padStart(64, "0"));
  return S("swapExactIn((address,address,uint24,int24,address),bool,uint128,uint128,uint256)") + [...key, ...tail].join("");
}

// --- the files the person's script writes ---

/** `NAME=0x…` lines (comments and blanks skipped) → { NAME: value }. */
export function parseAddresses(text) {
  const out = {};
  for (const line of String(text).split("\n")) {
    const m = line.trim().match(/^([A-Z][A-Z0-9_]*)=(\S+)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Tab-separated `chainId step hash block [contract]` lines → transactions, in order. */
export function parseTxs(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [chainId, step, hash, block, contract] = line.split("\t");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash ?? "")) throw new Error(`not a transaction hash: ${line}`);
    out.push({ chainId: Number(chainId), step, hash: hash.toLowerCase(), block: Number(block), ...(contract ? { contract: contract.toLowerCase() } : {}) });
  }
  return out;
}

/**
 * Lines for txs.tsv from one forge broadcast record: `chainId step hash block contract`. With more than one transaction
 * the step gets the contract created or the function called, as `deploy:WatchTank`. Transactions that went through are
 * kept even when a later one in the same run failed or was never sent; those are listed in `problems`.
 */
export function broadcastTxs(record, step) {
  const { transactions = [], receipts = [], chain } = record;
  const byHash = new Map(receipts.map((r) => [String(r.transactionHash).toLowerCase(), r]));
  const lines = [];
  const problems = [];
  transactions.forEach((t, i) => {
    const what = t.transactionType === "CALL" ? String(t.function ?? "call").split("(")[0] : t.contractName;
    const label = transactions.length > 1 ? `${step}:${what}` : step;
    const r = (t.hash && byHash.get(String(t.hash).toLowerCase())) || receipts[i];
    if (!r) problems.push(`${label}: no receipt (not sent, or not mined yet)`);
    else if (Number(r.status) !== 1) problems.push(`${label}: transaction ${r.transactionHash} failed`);
    else lines.push([chain, label, r.transactionHash, Number(r.blockNumber), r.contractAddress ?? ""].join("\t"));
  });
  return { lines, problems };
}

export function parseEvidence(text) {
  return String(text)
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// --- matching changes with their reports ---

/**
 * One run per FeeUpdated of the pool, matched by transaction and change number with PoolReflexV2's Reflex on Lasna
 * and PoolGuardV2's Marked or MarkKept on Base Sepolia (Reactive carries both into each). The change number tells
 * apart two changes made in one transaction.
 * `baseTimes` and `lasnaTimes` map block numbers to block timestamps.
 */
export function buildRuns({ fees, marks, reflexes, baseTimes, lasnaTimes }) {
  // The change number's place in the data: Marked and MarkKept (status, status, reason, change, ...), Reflex (reason,
  // status, change, ...).
  const byOrigin = (logs, changeAt) => {
    const m = new Map();
    for (const l of logs) {
      const k = `${l.topics[2].toLowerCase()}:${Number(BigInt(`0x${words(l.data)[changeAt]}`))}`;
      if (!m.has(k)) m.set(k, l);
    }
    return m;
  };
  const markOf = byOrigin(marks, 3);
  const reflexOf = byOrigin(reflexes, 2);
  return fees
    .map((f) => {
      const d = words(f.data);
      const feeTx = f.transactionHash.toLowerCase();
      const feeBlock = Number(f.blockNumber);
      const run = {
        change: Number(BigInt(f.topics[2])),
        oldFee: num(d[0]),
        newFee: num(d[1]),
        feeTx,
        feeBlock,
        feeTime: baseTimes.get(feeBlock) ?? null,
        result: "no mark",
      };
      const key = `${feeTx}:${run.change}`;
      const r = reflexOf.get(key);
      if (r) {
        const block = Number(r.blockNumber);
        run.reactive = { tx: r.transactionHash.toLowerCase(), block, time: lasnaTimes.get(block) ?? null };
        if (run.feeTime != null && run.reactive.time != null) run.reactive.seconds = run.reactive.time - run.feeTime;
      }
      const m = markOf.get(key);
      if (m) {
        const md = words(m.data);
        const markBlock = Number(m.blockNumber);
        const marked = m.topics[0].toLowerCase() === T.Marked;
        run.result = marked ? "marked" : "kept";
        // Marked(oldStatus, newStatus, ...) and MarkKept(status, requested, ...): the status the pool has after it.
        run.status = num(md[marked ? 1 : 0]);
        if (!marked) run.requested = num(md[1]);
        run.markTx = m.transactionHash.toLowerCase();
        run.markBlock = markBlock;
        run.markTime = baseTimes.get(markBlock) ?? null;
        run.blocks = markBlock - feeBlock;
        if (run.feeTime != null && run.markTime != null) run.seconds = run.markTime - run.feeTime;
      }
      return run;
    })
    .sort((a, b) => a.change - b.change);
}

export function summarize(runs) {
  const reported = runs.filter((r) => r.result !== "no mark" && r.seconds != null);
  const seconds = reported.map((r) => r.seconds);
  const reactive = runs.filter((r) => r.reactive?.seconds != null).map((r) => r.reactive.seconds);
  return {
    changes: runs.length,
    reported: reported.length,
    missing: runs.length - reported.length,
    medianSeconds: median(seconds),
    p90Seconds: quantile(seconds, 0.9),
    minSeconds: seconds.length ? Math.min(...seconds) : null,
    maxSeconds: seconds.length ? Math.max(...seconds) : null,
    medianBlocks: median(reported.map((r) => r.blocks)),
    medianReactiveSeconds: median(reactive),
  };
}

// --- JSON-RPC ---

export function makeChain(url) {
  async function send(method, params, tries = 5) {
    for (let i = 1; ; i++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return await res.json();
      } catch (err) {
        if (i >= tries) throw err;
        await sleep(500 * i);
      }
    }
  }
  async function rpc(method, params) {
    for (let i = 1; ; i++) {
      const body = await send(method, params);
      if (!body.error) return body.result;
      // A revert is an answer; anything else (rate limits, a node behind) is tried again.
      if (i >= 5 || body.error.code === 3) throw new Error(`${method}: ${body.error.message}`);
      await sleep(500 * i);
    }
  }
  const times = new Map();
  const chain = {
    url,
    rpc,
    async head() {
      return Number(await rpc("eth_blockNumber", []));
    },
    async time(n) {
      if (!times.has(n)) times.set(n, Number((await rpc("eth_getBlockByNumber", [hex(n), false])).timestamp));
      return times.get(n);
    },
    times,
    async call(to, data, block = "latest") {
      return rpc("eth_call", [{ to, data }, typeof block === "number" ? hex(block) : block]);
    },
    /** eth_call that may revert: { ok, data }. */
    async tryCall(tx, block) {
      const body = await send("eth_call", [tx, typeof block === "number" ? hex(block) : block]);
      if (!body.error) return { ok: true, data: body.result };
      if (body.error.code !== 3 && !body.error.data) throw new Error(`eth_call: ${body.error.message}`);
      return { ok: false, data: body.error.data ?? "0x", message: body.error.message };
    },
    async word(to, sig, arg32 = "", block = "latest") {
      return BigInt(await chain.call(to, S(sig) + arg32, block));
    },
    async address(to, sig, block = "latest") {
      return `0x${(await chain.call(to, S(sig), block)).slice(-40)}`.toLowerCase();
    },
    async logs(address, topics, from, to) {
      const found = [];
      for (let a = from; a <= to; a += LOG_WINDOW) {
        const b = Math.min(a + LOG_WINDOW - 1, to);
        found.push(...(await rpc("eth_getLogs", [{ address, fromBlock: hex(a), toBlock: hex(b), topics }])));
      }
      return found;
    },
    /**
     * First block at or after `unix`, or the head if none is. Lasna's node keeps only recent blocks, so this walks back
     * from the head, doubling the step, and then bisects: it reads no block much older than `unix`. A block the node no
     * longer keeps counts as older than `unix`, so for a time before the oldest kept block it returns that block.
     */
    async blockAt(unix) {
      let hi = await chain.head();
      if ((await chain.time(hi)) < unix) return hi;
      let lo = hi;
      for (let step = 1; ; step *= 2) {
        lo = Math.max(hi - step, 0);
        const t = await keptTime(lo);
        if (t === null || t < unix) break;
        if (lo === 0) return 0;
        hi = lo;
      }
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        const t = await keptTime(mid);
        if (t === null || t < unix) lo = mid;
        else hi = mid;
      }
      return hi;
    },
  };
  /** A block's timestamp, or null if the node no longer keeps the block. */
  async function keptTime(n) {
    if (times.has(n)) return times.get(n);
    const body = await send("eth_getBlockByNumber", [hex(n), false]);
    if (!body.error) {
      if (body.result === null) return null;
      times.set(n, Number(body.result.timestamp));
      return times.get(n);
    }
    if (/not found|pruned|missing|unavailable/i.test(body.error.message ?? "")) return null;
    return chain.time(n);
  }
  return chain;
}

// --- commands ---

async function waitMark(base, { guard, pool, change, timeout }) {
  const want = Number(change);
  const started = Date.now();
  for (;;) {
    const mark = decodeMark(await base.call(guard, S("markOf(bytes32)") + pad32(pool)));
    if (mark.change >= want) {
      console.log(JSON.stringify({ change: mark.change, status: mark.status, label: STATUS[mark.status], waitedSeconds: (Date.now() - started) / 1000 }));
      return 0;
    }
    if (Date.now() - started > Number(timeout) * 1000) {
      console.error(`no report of change ${want} within ${timeout} s (PoolGuardV2 has change ${mark.change})`);
      return 1;
    }
    await sleep(1000);
  }
}

async function pinned(base) {
  const block = await base.head();
  return { block, time: await base.time(block) };
}

async function refusal(base, { swapper, pool, from, out, expect }) {
  const at = await pinned(base);
  const hook = await base.address(swapper, "hook()", at.block);
  const guard = await base.address(swapper, "guard()", at.block);
  const key = await base.call(hook, S("keyOf(bytes32)") + pad32(pool), at.block);
  const data = swapCalldata(key, true, PROBE_WEI, 1n, at.time + 600);
  const res = await base.tryCall({ from, to: swapper, data, value: hex(PROBE_WEI) }, at.block);
  const mark = decodeMark(await base.call(guard, S("markOf(bytes32)") + pad32(pool), at.block));
  const record = {
    kind: "refusal",
    chainId: Number(await base.rpc("eth_chainId", [])),
    block: at.block,
    blockTime: at.time,
    contract: swapper.toLowerCase(),
    call: "swapExactIn: 0.0001 ETH in, minOut 1",
    from: from.toLowerCase(),
    poolId: pool.toLowerCase(),
    refused: !res.ok,
    error: res.ok ? null : decodeError(res.data),
    revertData: res.ok ? null : res.data,
    changeAtBlock: Number(await base.word(hook, "changeOf(bytes32)", pad32(pool), at.block)),
    markAtBlock: mark,
  };
  appendFileSync(out, `${JSON.stringify(record)}\n`);
  console.log(JSON.stringify(record));
  const name = record.error?.name;
  if (expect ? name !== expect : !REFUSALS.includes(name)) {
    console.error(`expected ${expect ?? REFUSALS.join(" or ")}, got ${res.ok ? "a swap that would go through" : name}`);
    return 1;
  }
  return 0;
}

async function preview(base, { tester, pool, out, expect }) {
  const at = await pinned(base);
  const res = await base.tryCall({ to: tester, data: S("preview(bytes32)") + pad32(pool) }, at.block);
  if (!res.ok) throw new Error(`preview reverted: ${JSON.stringify(decodeError(res.data))}`);
  const record = {
    kind: "preview",
    chainId: Number(await base.rpc("eth_chainId", [])),
    block: at.block,
    blockTime: at.time,
    contract: tester.toLowerCase(),
    poolId: pool.toLowerCase(),
    report: decodeReport(res.data),
  };
  appendFileSync(out, `${JSON.stringify(record)}\n`);
  console.log(JSON.stringify(record));
  if (expect && record.report.outcome !== expect) {
    console.error(`expected ${expect}, got ${record.report.outcome}`);
    return 1;
  }
  return 0;
}

const link = (chainId, kind, value) => (EXPLORERS[chainId] ? `${EXPLORERS[chainId][kind]}${value}` : null);

async function record(base, lasna, opts) {
  const a = parseAddresses(readFileSync(opts.addresses, "utf8"));
  for (const k of ["HOOK", "TANK", "REFLEX", "GUARD", "TESTER", "SWAPPER", "POOL", "VISITOR"]) {
    if (!a[k]) throw new Error(`${opts.addresses} has no ${k}`);
  }
  const txs = parseTxs(readFileSync(opts.txs, "utf8"));
  const evidence = opts.evidence ? parseEvidence(readFileSync(opts.evidence, "utf8")) : [];
  const baseId = Number(await base.rpc("eth_chainId", []));
  const lasnaId = Number(await lasna.rpc("eth_chainId", []));
  const [hook, tank, reflex, guard, tester, swapper] = ["HOOK", "TANK", "REFLEX", "GUARD", "TESTER", "SWAPPER"].map((k) => a[k].toLowerCase());
  const pool = a.POOL.toLowerCase();
  const p = pad32(pool);

  const wiring = {
    "guard.tester() == tester": (await base.address(guard, "tester()")) === tester,
    "guard._CALLBACK_SENDER() == reflex": (await base.address(guard, "_CALLBACK_SENDER()")) === reflex,
    "tank.guard() == guard": (await base.address(tank, "guard()")) === guard,
    "tank.reflex() == reflex": (await base.address(tank, "reflex()")) === reflex,
    "hook.tank() == tank": (await base.address(hook, "tank()")) === tank,
    "tester.hook() == hook": (await base.address(tester, "hook()")) === hook,
    "tester.guard() == guard": (await base.address(tester, "guard()")) === guard,
    "swapper.hook() == hook": (await base.address(swapper, "hook()")) === hook,
    "swapper.guard() == guard": (await base.address(swapper, "guard()")) === guard,
    "reflex.hook() == hook (Lasna)": (await lasna.address(reflex, "hook()")) === hook,
    "reflex.guard() == guard (Lasna)": (await lasna.address(reflex, "guard()")) === guard,
  };
  const settings = {
    watchFeeWei: (await base.word(hook, "watchFee()")).toString(),
    stableSeconds: Number(await base.word(guard, "stableSeconds()")),
    maxFee: Number(await base.word(tester, "maxFee()")),
    trialUsdc: (await base.word(tester, "trialUsdc()")).toString(),
    maxLossBps: Number(await base.word(tester, "maxLossBps()")),
    unreportedAfterSeconds: Number(await base.word(tester, "unreportedAfter()")),
    refillAtWei: (await base.word(tank, "refillAt()")).toString(),
    callbackGasLimit: Number(await lasna.word(reflex, "CALLBACK_GAS_LIMIT()")),
  };

  const opened = txs.find((t) => (t.step === "open" || t.step.startsWith("open:")) && t.chainId === baseId);
  if (!opened) throw new Error(`${opts.txs} has no "open" step`);
  const head = await base.head();
  const fees = await base.logs(hook, [T.FeeUpdated, `0x${p}`], opened.block, head);
  const guardLogs = await base.logs(guard, [[T.Marked, T.MarkKept, T.Reopened], `0x${p}`], opened.block, head);
  const marks = guardLogs.filter((l) => l.topics[0] !== T.Reopened);
  const reopens = guardLogs.filter((l) => l.topics[0] === T.Reopened);
  const tested = await base.logs(tester, [T.PoolTested, `0x${p}`], opened.block, head);
  const swaps = await base.logs(swapper, [T.Swapped, `0x${p}`], opened.block, head);
  const topUps = await base.logs(tank, [T.ToppedUp], opened.block, head);

  for (const l of [...fees, ...marks]) await base.time(Number(l.blockNumber));
  const firstTime = await base.time(opened.block);
  const lasnaFrom = await lasna.blockAt(firstTime - 120);
  const reflexes = await lasna.logs(reflex, [T.Reflex, `0x${p}`], lasnaFrom, await lasna.head());
  for (const l of reflexes) await lasna.time(Number(l.blockNumber));
  const runs = buildRuns({ fees, marks, reflexes, baseTimes: base.times, lasnaTimes: lasna.times });
  const summary = summarize(runs);

  const tx = (t) => ({ ...t, url: link(t.chainId, "tx", t.hash) });
  const event = (l, fields) => ({ tx: l.transactionHash.toLowerCase(), block: Number(l.blockNumber), url: link(baseId, "tx", l.transactionHash), ...fields });
  const platform = {
    schema: SCHEMA,
    recordedAt: new Date().toISOString(),
    commit: opts.commit ?? null,
    chains: {
      base: { chainId: baseId, name: EXPLORERS[baseId]?.name ?? "local fork" },
      lasna: { chainId: lasnaId, name: EXPLORERS[lasnaId]?.name ?? "local fork" },
    },
    contracts: {
      OpenFeeHook: { chainId: baseId, address: hook, url: link(baseId, "address", hook) },
      WatchTank: { chainId: baseId, address: tank, url: link(baseId, "address", tank) },
      PoolGuardV2: { chainId: baseId, address: guard, url: link(baseId, "address", guard) },
      PoolTester: { chainId: baseId, address: tester, url: link(baseId, "address", tester) },
      GuardedSwap: { chainId: baseId, address: swapper, url: link(baseId, "address", swapper) },
      PoolReflexV2: { chainId: lasnaId, address: reflex, url: link(lasnaId, "address", reflex) },
    },
    settings,
    wiring,
    deployment: txs.filter((t) => t.step.startsWith("deploy")).map(tx),
    visit: {
      visitor: a.VISITOR.toLowerCase(),
      poolId: pool,
      position: a.POSITION ?? null,
      transactions: txs.filter((t) => !t.step.startsWith("deploy")).map(tx),
      refusals: evidence.filter((e) => e.kind === "refusal"),
      previews: evidence.filter((e) => e.kind === "preview"),
      reopens: reopens.map((l) => {
        const d = words(l.data);
        return event(l, { oldStatus: num(d[0]), change: num(d[1]), tested: num(d[2]) === 1, by: addr(l.topics[2]), originTx: l.topics[3] });
      }),
      tests: tested.map((l) => {
        const d = words(l.data);
        return event(l, { change: num(d[0]), fee: num(d[1]), ethOut: uint(d[2]).toString(), usdcBack: uint(d[3]).toString(), lossBps: num(d[4]) });
      }),
      swaps: swaps.map((l) => {
        const d = words(l.data);
        return event(l, { trader: addr(l.topics[2]), zeroForOne: num(d[0]) === 1, amountIn: uint(d[1]).toString(), amountOut: uint(d[2]).toString() });
      }),
      topUps: topUps.map((l) => {
        const d = words(l.data);
        return event(l, { toGuardWei: uint(d[0]).toString(), toReflexWei: uint(d[1]).toString() });
      }),
      now: {
        block: head,
        fee: Number(await base.word(hook, "feeOf(bytes32)", p)),
        change: Number(await base.word(hook, "changeOf(bytes32)", p)),
        mark: decodeMark(await base.call(guard, S("markOf(bytes32)") + p)),
      },
    },
  };
  const latency = {
    schema: LATENCY_SCHEMA,
    measuredAt: platform.recordedAt,
    commit: platform.commit,
    origin: { chainId: baseId, hook, poolId: pool },
    reactive: { chainId: lasnaId, poolReflexV2: reflex },
    destination: { chainId: baseId, poolGuardV2: guard },
    method:
      "seconds = PoolGuardV2 Marked/MarkKept block timestamp - FeeUpdated block timestamp; reactive.seconds = PoolReflexV2 Reflex block timestamp on Lasna - FeeUpdated block timestamp; matched by the origin transaction",
    summary,
    runs,
  };
  const dir = resolve(opts["out-dir"]);
  writeFileSync(resolve(dir, "platform-base-sepolia.json"), `${JSON.stringify(platform, null, 2)}\n`);
  writeFileSync(resolve(dir, "platform-latency-base-sepolia.json"), `${JSON.stringify(latency, null, 2)}\n`);
  console.log(JSON.stringify({ wiring: Object.values(wiring).every(Boolean), ...summary }));
  const broken = Object.entries(wiring).filter(([, ok]) => !ok);
  if (broken.length) {
    console.error(`wiring: ${broken.map(([k]) => k).join(", ")}`);
    return 1;
  }
  return summary.missing ? 1 : 0;
}

export async function main(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      guard: { type: "string" },
      pool: { type: "string" },
      change: { type: "string" },
      timeout: { type: "string", default: "300" },
      swapper: { type: "string" },
      tester: { type: "string" },
      from: { type: "string" },
      out: { type: "string" },
      expect: { type: "string" },
      addresses: { type: "string" },
      txs: { type: "string" },
      evidence: { type: "string" },
      file: { type: "string" },
      step: { type: "string" },
      commit: { type: "string" },
      "out-dir": { type: "string", default: resolve(here, "../../deployments") },
      "base-rpc": { type: "string", default: BASE_RPC },
      "lasna-rpc": { type: "string", default: LASNA_RPC },
    },
  });
  const base = makeChain(values["base-rpc"]);
  const lasna = makeChain(values["lasna-rpc"]);
  const need = (...ks) => {
    for (const k of ks) if (!values[k]) throw new Error(`--${k} is required`);
  };
  switch (positionals[0]) {
    case "wait-mark":
      need("guard", "pool", "change");
      return waitMark(base, values);
    case "refusal":
      need("swapper", "pool", "from", "out");
      return refusal(base, values);
    case "preview":
      need("tester", "pool", "out");
      return preview(base, values);
    case "txs": {
      need("file", "step");
      const { lines, problems } = broadcastTxs(JSON.parse(readFileSync(values.file, "utf8")), values.step);
      for (const line of lines) console.log(line);
      for (const p of problems) console.error(p);
      return problems.length ? 1 : 0;
    }
    case "record":
      need("addresses", "txs");
      return record(base, lasna, values);
    default:
      throw new Error("usage: platform.mjs wait-mark | refusal | preview | txs | record (see the top of the file)");
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
