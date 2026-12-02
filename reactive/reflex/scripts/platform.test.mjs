import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ERRORS,
  SELECTORS,
  TOPICS,
  broadcastTxs,
  buildRuns,
  decodeError,
  decodeMark,
  decodeReport,
  main,
  makeChain,
  parseAddresses,
  parseTxs,
  summarize,
  swapCalldata,
  words,
} from "./platform.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const abiDir = resolve(here, "../../platform/abi");
const ABIS = ["OpenFeeHook", "PoolGuardV2", "PoolTester", "GuardedSwap", "WatchTank", "PoolReflexV2"].map((n) =>
  JSON.parse(readFileSync(join(abiDir, `${n}.json`), "utf8")),
);
const type = (p) => (p.type.startsWith("tuple") ? `(${p.components.map(type).join(",")})${p.type.slice(5)}` : p.type);
const signature = (item) => `${item.name}(${item.inputs.map(type).join(",")})`;
const inAbis = (kind) => new Set(ABIS.flat().filter((i) => i.type === kind).map(signature));

const w = (v) => BigInt(v).toString(16).padStart(64, "0");
const h = (c) => `0x${c.repeat(64)}`;
const POOL = h("e");

test("every event and function the record reads is in the published ABIs", () => {
  const events = inAbis("event");
  for (const [, sig] of Object.values(TOPICS)) assert.ok(events.has(sig), sig);
  const functions = inAbis("function");
  for (const sig of Object.keys(SELECTORS)) assert.ok(functions.has(sig), sig);
  const errors = inAbis("error");
  for (const [name, types] of Object.values(ERRORS)) {
    const sig = `${name}(${types.join(",")})`;
    assert.ok(errors.has(sig), sig);
  }
});

test("decodeError reads GuardedSwap's refusals and leaves others unknown", () => {
  assert.deepEqual(decodeError(`0x5b61d5ec${POOL.slice(2)}${w(2)}`), { name: "PoolNotOpen", selector: "0x5b61d5ec", args: [POOL, 2] });
  assert.deepEqual(decodeError(`0x384ac68e${POOL.slice(2)}${w(4)}${w(3)}`).args, [POOL, "4", "3"]);
  assert.equal(decodeError("0x12345678").name, "unknown");
  assert.equal(decodeError("0x").name, "empty");
  assert.equal(decodeError(undefined).name, "empty");
});

test("decodeMark and decodeReport follow the structs", () => {
  const reason = Buffer.from("fee_changed").toString("hex").padEnd(64, "0");
  assert.deepEqual(decodeMark(`0x${w(2)}${w(100)}${w(160)}${w(7)}${w(1234)}${reason}${"ab".repeat(32)}`), {
    status: 2,
    markedAt: 100,
    lastChangeAt: 160,
    change: 7,
    originBlock: 1234,
    reason: "fee_changed",
    originTx: `0x${"ab".repeat(32)}`,
  });
  const r = decodeReport(`0x${[6, 0, 2, 100_000, 3, 3, 0, 0, 0].map(w).join("")}`);
  assert.equal(r.outcome, "FeeTooHigh");
  assert.equal(r.fee, 100_000);
  assert.equal(decodeReport(`0x${[0, 0, 2, 500, 5, 5, 1e15, 999_000, 10].map(w).join("")}`).lossBps, 10);
});

test("swapCalldata puts the key's five words, then direction, amounts and deadline", () => {
  const key = `0x${w(0)}${w("0x036cbd53842c5426634e7929541ec2318f3dcf7e")}${w(0x800000)}${w(60)}${w("0x00eb66e1030562ca0825ec0208778b0cc2822000")}`;
  const data = swapCalldata(key, true, 10n ** 14n, 1n, 1_800_000_000);
  assert.ok(data.startsWith("0x2e36209c"));
  const ws = words(`0x${data.slice(10)}`);
  assert.equal(ws.length, 9);
  assert.deepEqual(ws.slice(5).map((x) => BigInt(`0x${x}`)), [1n, 10n ** 14n, 1n, 1_800_000_000n]);
  assert.throws(() => swapCalldata("0x", true, 1n, 1n, 1));
});

test("the person's files parse, and a broken hash stops the record", () => {
  assert.deepEqual(parseAddresses("# addresses\nHOOK=0xabc\n\nPOOL=0xdef\nnot a line\n"), { HOOK: "0xabc", POOL: "0xdef" });
  const txs = parseTxs(`84532\tdeploy:tank\t${h("A")}\t10\t0x00000000000000000000000000000000000000aa\n84532\topen\t${h("b")}\t12\n`);
  assert.deepEqual(txs[1], { chainId: 84532, step: "open", hash: h("b"), block: 12 });
  assert.equal(txs[0].hash, h("a"));
  assert.throws(() => parseTxs("84532\topen\t0x12\t1\n"), /not a transaction hash/);
});

test("broadcastTxs turns a forge record into txs.tsv lines, and keeps what went through when a later one failed", () => {
  const record = {
    chain: 84532,
    transactions: [
      { transactionType: "CREATE", contractName: "WatchTank", hash: h("a") },
      { transactionType: "CALL", contractName: null, function: "deploy(bytes32,bytes)", hash: h("b") },
    ],
    receipts: [
      { transactionHash: h("b"), blockNumber: "0x11", status: "0x1", contractAddress: null },
      { transactionHash: h("a"), blockNumber: "0x10", status: "0x1", contractAddress: "0x00000000000000000000000000000000000000aa" },
    ],
  };
  const { lines, problems } = broadcastTxs(record, "deploy");
  assert.deepEqual(problems, []);
  assert.deepEqual(lines, [`84532\tdeploy:WatchTank\t${h("a")}\t16\t0x00000000000000000000000000000000000000aa`, `84532\tdeploy:deploy\t${h("b")}\t17\t`]);
  assert.deepEqual(parseTxs(lines.join("\n")).map((t) => t.step), ["deploy:WatchTank", "deploy:deploy"]);
  const one = { ...record, transactions: record.transactions.slice(1), receipts: record.receipts.slice(0, 1) };
  assert.equal(broadcastTxs(one, "setFee 3000").lines[0].split("\t")[1], "setFee 3000");

  // The pool opened, then the liquidity failed: the open stays on record, so its change is still measured.
  record.receipts[0].status = "0x0";
  const half = broadcastTxs(record, "open");
  assert.deepEqual(half.lines.map((l) => l.split("\t")[1]), ["open:WatchTank"]);
  assert.match(half.problems[0], /open:deploy: transaction .* failed/);
  // Sent but no receipt yet, and records without hashes (matched by order).
  const unsent = broadcastTxs({ chain: 84532, transactions: record.transactions.map(({ hash, ...t }) => t), receipts: [record.receipts[1]] }, "x");
  assert.equal(unsent.lines.length, 1);
  assert.match(unsent.problems[0], /x:deploy: no receipt/);
});

/** Logs shaped as eth_getLogs returns them. */
const log = (topic0, topics, data, block, tx) => ({ topics: [topic0, ...topics], data, blockNumber: `0x${block.toString(16)}`, transactionHash: tx });

test("runs match every change with its Reflex and its mark by the origin transaction and change number", () => {
  const fee = (change, o, n, block, tx) => log(TOPICS.FeeUpdated[0], [POOL, `0x${w(change)}`], `0x${w(o)}${w(n)}`, block, tx);
  // Marked(oldStatus, newStatus, reason, change, originBlock); MarkKept(status, requested, reason, change, originBlock).
  const mark = (kind, first, second, change, block, tx, origin) =>
    log(TOPICS[kind][0], [POOL, origin], `0x${w(first)}${w(second)}${w(0)}${w(change)}${w(block - 5)}`, block, tx);
  // Reflex(reason, status, change, oldFee, newFee, originBlock)
  const reflex = (change, block, tx, origin) => log(TOPICS.Reflex[0], [POOL, origin], `0x${w(0)}${w(2)}${w(change)}${w(0)}${w(0)}${w(0)}`, block, tx);
  // Changes 4 and 5 come from one transaction.
  const fees = [
    fee(2, 500, 100_000, 120, h("2")),
    fee(1, 0, 500, 100, h("1")),
    fee(3, 100_000, 500, 140, h("3")),
    fee(5, 3000, 500, 150, h("45")),
    fee(4, 500, 3000, 150, h("45")),
  ];
  const marks = [
    mark("Marked", 0, 2, 1, 105, h("a"), h("1")),
    mark("MarkKept", 3, 2, 2, 126, h("b"), h("2")),
    mark("MarkKept", 3, 2, 2, 130, h("c"), h("2")),
    mark("MarkKept", 3, 2, 5, 153, h("e5"), h("45")),
    mark("MarkKept", 3, 2, 4, 152, h("e4"), h("45")),
  ];
  const reflexes = [reflex(1, 9_000, h("d"), h("1")), reflex(5, 9_010, h("f5"), h("45")), reflex(4, 9_009, h("f4"), h("45"))];
  const baseTimes = new Map([[100, 1000], [105, 1001], [120, 1010], [126, 1012], [130, 1013], [140, 1020], [150, 1030], [152, 1031], [153, 1032]]);
  const lasnaTimes = new Map([[9_000, 1000], [9_009, 1030], [9_010, 1031]]);
  const runs = buildRuns({ fees, marks, reflexes, baseTimes, lasnaTimes });

  assert.deepEqual(runs.map((r) => r.change), [1, 2, 3, 4, 5]);
  assert.equal(runs[0].status, 2, "Marked: the new status");
  assert.equal(runs[1].status, 3, "MarkKept: the status in force, not the one asked for");
  assert.equal(runs[1].requested, 2);
  assert.equal(runs[3].markTx, h("e4"), "two changes in one transaction each get their own mark");
  assert.equal(runs[4].markTx, h("e5"));
  assert.equal(runs[3].reactive.tx, h("f4"));
  assert.equal(runs[4].reactive.tx, h("f5"));
  assert.equal(runs[4].seconds, 2);
  assert.equal(runs[0].result, "marked");
  assert.equal(runs[0].seconds, 1);
  assert.equal(runs[0].blocks, 5);
  assert.deepEqual(runs[0].reactive, { tx: h("d"), block: 9_000, time: 1000, seconds: 0 });
  assert.equal(runs[1].result, "kept");
  assert.equal(runs[1].markTx, h("b"), "the first mark for the change counts");
  assert.equal(runs[1].seconds, 2);
  assert.equal(runs[2].result, "no mark");
  assert.equal(runs[2].seconds, undefined);

  assert.deepEqual(summarize(runs), {
    changes: 5,
    reported: 4,
    missing: 1,
    medianSeconds: 1.5,
    p90Seconds: 2,
    minSeconds: 1,
    maxSeconds: 2,
    medianBlocks: 4,
    medianReactiveSeconds: 0,
  });
});

/** A JSON-RPC node that answers from a table: eth_call by `to` and selector. */
async function fakeNode(calls) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      seen.push({ method, params });
      const reply = (x) => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...x }));
      if (method === "eth_chainId") return reply({ result: "0x14a34" });
      if (method === "eth_blockNumber") return reply({ result: "0x64" });
      if (method === "eth_getBlockByNumber") return reply({ result: { timestamp: "0x6b49d200" } });
      if (method === "eth_call") return reply(calls(params[0]));
      reply({ error: { code: -32601, message: "no" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

test("refusal records GuardedSwap's revert at a pinned block, and fails when the swap would go through", async () => {
  const swapper = "0x00000000000000000000000000000000000000c1";
  const hook = "0x00000000000000000000000000000000000000c2";
  const guard = "0x00000000000000000000000000000000000000c3";
  const visitor = "0x00000000000000000000000000000000000000c4";
  let open = false;
  const node = await fakeNode((tx) => {
    const sel = tx.data.slice(0, 10);
    if (sel === SELECTORS["hook()"]) return { result: `0x${w(hook)}` };
    if (sel === SELECTORS["guard()"]) return { result: `0x${w(guard)}` };
    if (sel === SELECTORS["keyOf(bytes32)"]) return { result: `0x${[0, 1, 0x800000, 60, hook].map(w).join("")}` };
    if (sel === SELECTORS["changeOf(bytes32)"]) return { result: `0x${w(1)}` };
    if (sel === SELECTORS["markOf(bytes32)"]) return { result: `0x${[2, 0, 0, 1, 0, 0, 0].map(w).join("")}` };
    if (open) return { result: `0x${w(1)}` };
    return { error: { code: 3, message: "execution reverted", data: `0x5b61d5ec${POOL.slice(2)}${w(2)}` } };
  });
  const out = join(mkdtempSync(join(tmpdir(), "platform-")), "evidence.jsonl");
  const args = ["refusal", "--swapper", swapper, "--pool", POOL, "--from", visitor, "--out", out, "--base-rpc", node.url];
  try {
    assert.equal(await main(args), 0);
    const [first] = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(first.block, 100);
    assert.equal(first.refused, true);
    assert.deepEqual(first.error.args, [POOL, 2]);
    assert.equal(first.markAtBlock.status, 2);
    const swapCall = node.seen.find((s) => s.method === "eth_call" && s.params[0].data.startsWith("0x2e36209c"));
    assert.equal(swapCall.params[1], "0x64", "pinned to the block it read");
    assert.equal(swapCall.params[0].value, "0x5af3107a4000");
    assert.equal(swapCall.params[0].from, visitor);

    assert.equal(await main([...args, "--expect", "PoolChangeNotReported"]), 1, "another refusal than the one expected");
    open = true;
    assert.equal(await main(args), 1, "a swap that would go through is not a refusal");
    assert.equal(readFileSync(out, "utf8").trim().split("\n").length, 3, "every attempt is on the record");
  } finally {
    node.close();
  }
});

test("wait-mark returns once PoolGuardV2 has the change, and gives up after the timeout", async () => {
  let change = 1;
  const node = await fakeNode(() => ({ result: `0x${[2, 0, 0, Math.max(change++, 0), 0, 0, 0].map(w).join("")}` }));
  const guard = "0x00000000000000000000000000000000000000c3";
  try {
    assert.equal(await main(["wait-mark", "--guard", guard, "--pool", POOL, "--change", "2", "--base-rpc", node.url]), 0);
    change = -1e9; // reads far behind: the change never arrives
    assert.equal(await main(["wait-mark", "--guard", guard, "--pool", POOL, "--change", "2", "--timeout", "0", "--base-rpc", node.url]), 1);
  } finally {
    node.close();
  }
});

test("an unknown command says how to use it", async () => {
  await assert.rejects(main(["nope"]), /usage/);
  await assert.rejects(main(["refusal", "--pool", POOL]), /--swapper is required/);
});

test("blockAt finds a time near the head without reading blocks the node no longer keeps", async () => {
  // 1,000,000 blocks, one a second from t = 1,000,000; the node keeps only the newest 5,000 (as Lasna's prunes).
  const HEAD = 1_000_000;
  const KEPT_FROM = HEAD - 5_000;
  const read = [];
  let style = "error";
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      const reply = (x) => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...x }));
      if (method === "eth_blockNumber") return reply({ result: `0x${HEAD.toString(16)}` });
      if (method === "eth_getBlockByNumber") {
        const n = Number(params[0]);
        read.push(n);
        if (n < KEPT_FROM) {
          if (style === "null") return reply({ result: null });
          return reply({ error: { code: -32000, message: `block not found with number ${params[0]}` } });
        }
        return reply({ result: { timestamp: `0x${(1_000_000 + n).toString(16)}` } });
      }
      reply({ error: { code: -32601, message: "no" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const at = (n) => 1_000_000 + n;
    // Ten minutes before the head: exact, and nothing pruned was read.
    const near = makeChain(url);
    assert.equal(await near.blockAt(at(HEAD - 600)), HEAD - 600);
    assert.ok(read.every((n) => n >= KEPT_FROM), "read a pruned block");
    assert.ok(read.length < 30, `${read.length} reads`);
    // Between two blocks: the first one after.
    assert.equal(await makeChain(url).blockAt(at(HEAD - 600) - 0.5), HEAD - 600);
    // After the head: the head. At the head: the head.
    assert.equal(await makeChain(url).blockAt(at(HEAD) + 10), HEAD);
    assert.equal(await makeChain(url).blockAt(at(HEAD)), HEAD);
    // Older than every kept block: the oldest kept, whether the node answers with an error or with null.
    for (style of ["error", "null"]) {
      read.length = 0;
      assert.equal(await makeChain(url).blockAt(at(HEAD - 100_000)), KEPT_FROM, style);
      assert.ok(read.length < 50, `${style}: ${read.length} reads`);
    }
  } finally {
    server.close();
  }
});
