import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from "viem";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProofView } from "@/components/hsk-proof/proof-view";
import receipts from "./fixtures/receipts.json";
import { EVENTS, explorerUrl, judge, parseProof, proof, rowLabel, sections, units, VERDICTS, type ProofFile, type ProofRow, type Receipt } from "./proof";
import raw from "./proof.json";
import { createProofCache, readProof, rowKey, type ProofReport } from "./read";

// Real receipts of the listed transactions, read from the chains on 2026-11-30 and 2026-12-01 (status, sender, target and logs only).
const real = receipts as unknown as Record<string, Receipt>;
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const [deploy, approve1, swap1, , swap2, escrowRow, ...liveRows] = proof.rows;
/** The lines of one live order, in the order they are listed. */
const orderRows = (run: string) => liveRows.filter((r) => r.run === run);
const ORDERS = ["Live order 1", "Live order 2", "Live order 3"] as const;


type EventName = (typeof EVENTS)[number]["name"];

/** A log as the contract would emit it. */
function log(address: Address, eventName: EventName, args: Record<string, unknown>) {
  const abi = EVENTS.find((e) => e.name === eventName)!;
  const data = encodeAbiParameters(
    abi.inputs.filter((i) => !("indexed" in i && i.indexed)),
    abi.inputs.filter((i) => !("indexed" in i && i.indexed)).map((i) => args[i.name]) as never,
  );
  return { address, topics: encodeEventTopics({ abi: EVENTS, eventName, args } as never) as Hex[], data };
}

function receipt(tx: Hex, logs: Receipt["logs"], extra: Partial<Receipt> = {}): Receipt {
  return { status: "0x1", blockNumber: "0x64", transactionHash: tx, from: A(1), to: A(2), contractAddress: null, logs, ...extra };
}

const withSettlement: ProofFile = {
  ...proof,
  settlement: { chainId: 11155111, address: A(0xe5), token: { address: A(0x7e), symbol: "USDC", decimals: 6 } },
};

describe("the listed transactions", () => {
  it("each recorded receipt shows what its line says", () => {
    expect(judge(proof, deploy, real[deploy.tx]).state).toBe("success");
    expect(judge(proof, approve1, real[approve1.tx])).toEqual({ state: "success", what: "4 USDC for Uniswap v3" });
    expect(judge(proof, swap1, real[swap1.tx])).toEqual({ state: "success", what: "4 USDC → 0.002420037 WETH on Uniswap v3" });
    expect(judge(proof, swap2, real[swap2.tx])).toEqual({ state: "success", what: "4 USDC → 0.002421801 WETH on Uniswap v3" });
  });

  it("each live order's receipts show one order, its amount and how it was split, on a test network", () => {
    expect(judge(proof, escrowRow, real[escrowRow.tx])).toEqual({ state: "success", what: "Created 0x39d871ec…7284" });
    expect(liveRows.every((r) => ORDERS.includes(r.run as (typeof ORDERS)[number]))).toBe(true);
    expect(orderRows("Live order 1").map((r) => [r.kind, r.chainId])).toEqual([["hsp_payment", 11155111], ["register", 11155111], ["settle", 11155111]]);
    expect(orderRows("Live order 2").map((r) => [r.kind, r.chainId])).toEqual([["hsp_payment", 11155111], ["register", 11155111], ["settle", 11155111], ["approve", 8453], ["swap", 8453]]);
    expect(orderRows("Live order 3").map((r) => [r.kind, r.chainId])).toEqual([["hsp_payment", 11155111], ["register", 11155111], ["settle", 11155111], ["approve", 8453], ["swap", 8453], ["record", 177]]);
    const what = (row: ProofRow) => judge(proof, row, real[row.tx]);
    expect(orderRows("Live order 1").map(what)).toEqual([
      { state: "success", what: "0.100021 USDC into the escrow" },
      { state: "success", what: "0.100021 USDC · order 0x65230ed7…3629" },
      { state: "success", what: "Seller 0.092019, buyer 0.008002 USDC · order 0x65230ed7…3629" },
    ]);
    expect(orderRows("Live order 2").map(what)).toEqual([
      { state: "success", what: "0.100031 USDC into the escrow" },
      { state: "success", what: "0.100031 USDC · order 0x101eca0a…49ce" },
      { state: "success", what: "Seller 0.100031, buyer 0 USDC · order 0x101eca0a…49ce" },
      { state: "success", what: "2 USDC for LI.FI" },
      { state: "success", what: "2 USDC → 0.001174294 WETH on LI.FI" },
    ]);
    expect(orderRows("Live order 3").map(what)).toEqual([
      { state: "success", what: "0.100021 USDC into the escrow" },
      { state: "success", what: "0.100021 USDC · order 0x0842de95…6f7b" },
      { state: "success", what: "Seller 0, buyer 0.100021 USDC · order 0x0842de95…6f7b" },
      { state: "success", what: "2 USDC for KyberSwap" },
      { state: "success", what: "2 USDC → 0.001173939 WETH on KyberSwap" },
      { state: "success", what: "Refund · seller keeps 0% · -30 bps against the best route at Base block 64650804, as recorded by the buyer · names settlement 0xb98ff311…7a7e, network “HSP QA Ethereum Sepolia”" },
    ]);
    // Each settlement only as the verdict its event shows, and the three orders show one of each.
    const settles = ORDERS.map((run) => orderRows(run).find((r) => r.kind === "settle")!);
    for (const settle of settles) for (const verdict of VERDICTS) expect(judge(proof, { ...settle, verdict }, real[settle.tx]).state === "success", `${settle.run} as ${verdict}`).toBe(verdict === settle.verdict);
    expect(settles.map((r) => r.verdict)).toEqual(["partial", "buy", "refund"]);
    expect(sections(proof, true).flatMap((s) => s.slots).filter((s) => s.label.startsWith("Settled") && s.row === null)).toEqual([]);
    // Each receipt only as its own kind of line, and only of this escrow.
    const settled = liveRows.filter((r) => r.chainId === 11155111);
    for (const row of settled) for (const other of settled) if (row.kind !== other.kind) expect(judge(proof, { ...other, tx: row.tx }, real[row.tx]).state, `${row.kind} as ${other.kind}`).toBe("mismatch");
    const elsewhere: ProofFile = { ...proof, settlement: { ...proof.settlement!, address: A(9) } };
    for (const row of settled) expect(judge(elsewhere, row, real[row.tx]).state, row.kind).toBe("mismatch");
  });

  it("a receipt that shows something else never counts as success", () => {
    expect(judge(proof, { ...approve1, tx: swap1.tx }, real[swap1.tx]).state).toBe("mismatch");
    expect(judge(proof, { ...swap1, tx: approve1.tx }, real[approve1.tx]).state).toBe("mismatch");
    expect(judge(proof, swap1, real[swap2.tx]).state).toBe("mismatch");
    expect(judge(proof, swap1, { ...real[swap1.tx], status: "0x0" }).state).toBe("failed");
    expect(judge(proof, swap1, { ...real[swap1.tx], status: undefined as never }).state).toBe("not_read");
    expect(judge(proof, deploy, real[deploy.tx]).what).not.toContain("BestExecutionEscrow");
    expect(judge(proof, swap1, { ...real[swap1.tx], to: A(9) }).state).toBe("mismatch");
    const revoke = real[approve1.tx].logs.map((l) => ({ ...l, data: H(0) }));
    expect(judge(proof, approve1, { ...real[approve1.tx], logs: revoke }).state).toBe("mismatch");
    expect(judge(proof, deploy, { ...real[deploy.tx], contractAddress: A(9) }).state).toBe("mismatch");
    expect(judge(proof, { ...deploy, kind: "record" }, real[deploy.tx]).state).toBe("mismatch");
  });
});

it("an approval or swap from a wallet other than ours does not match", () => {
  // The same receipts with another sender, its token events rewritten to that sender.
  const from = A(0xbad);
  const swapped = (r: Receipt): Receipt => ({ ...r, from, logs: r.logs.map((l) => ({ ...l, topics: l.topics.map((t) => (t.endsWith(r.from.slice(2).toLowerCase()) ? H(0xbad) : t)) })) });
  expect(judge(proof, approve1, swapped(real[approve1.tx]))).toMatchObject({ state: "mismatch", what: expect.stringContaining("wallet") });
  expect(judge(proof, swap1, swapped(real[swap1.tx]))).toMatchObject({ state: "mismatch", what: expect.stringContaining("wallet") });
});

describe("lines that come later", () => {
  const tx = H(0xabc);
  const recordLogs = (kind: number, settlementTx: Hex, emitter: Address = proof.record.address, tca: Record<string, unknown> = {}) => [
    log(emitter, "TcaRecorded", { orderId: H(1), buyer: A(3), chainId: 8453n, blockNumber: 64225034n, routeHash: H(4), bestRouteHash: H(5), routeOut: 1n, bestOut: 2n, diffBps: -105, tcaHash: H(6), ...tca }),
    log(emitter, "Recorded", { orderId: H(1), buyer: A(3), kind, sellerShareBps: 0, promiseHash: H(7), settlementChainId: 11155111n, escrow: A(8), settlementNetwork: "HSP QA simulated", settlementTx }),
  ];

  it("a record shows the verdict, the difference and that no settlement happened, from its events", () => {
    const row: ProofRow = { kind: "record", chainId: 177, tx };
    const got = judge(proof, row, receipt(tx, recordLogs(2, H(0))));
    expect(got).toEqual({ state: "success", what: "Refund · seller keeps 0% · -105 bps against the best route at Base block 64225034, as recorded by the buyer · no settlement transaction, network “HSP QA simulated”" });
    expect(judge(proof, row, receipt(tx, recordLogs(2, H(0xbeef)))).what).toContain("names settlement 0x00000000…beef");
    expect(judge(proof, row, receipt(tx, recordLogs(2, H(0), proof.record.address, { chainId: 1n }))).state).toBe("mismatch");
    expect(judge(proof, row, receipt(tx, recordLogs(2, H(0), proof.record.address, { buyer: A(9) }))).state).toBe("mismatch");
    const long = recordLogs(2, H(0));
    long[1] = log(proof.record.address, "Recorded", { orderId: H(1), buyer: A(3), kind: 2, sellerShareBps: 0, promiseHash: H(7), settlementChainId: 1n, escrow: A(8), settlementNetwork: "n".repeat(300), settlementTx: H(0) });
    expect(judge(proof, row, receipt(tx, long)).what).toContain(`“${"n".repeat(60)}…”`);
    // The same events from another contract are not a record.
    expect(judge(proof, row, receipt(tx, recordLogs(2, H(0), A(9)))).state).toBe("mismatch");
  });

  it("settlement lines need the escrow's own events, and the verdict they claim", () => {
    const s = withSettlement.settlement!;
    const settled = (kind: number) => receipt(tx, [log(s.address, "Settled", { orderId: H(1), buyer: A(3), seller: A(4), kind, sellerShareBps: 5800, sellerAmount: 58_000n, buyerAmount: 42_000n })]);
    const row: ProofRow = { kind: "settle", chainId: s.chainId, tx, verdict: "partial" };
    expect(judge(withSettlement, row, settled(1))).toEqual({ state: "success", what: "Seller 0.058, buyer 0.042 USDC · order 0x00000000…0001" });
    expect(judge(withSettlement, row, settled(0)).state).toBe("mismatch");
    expect(judge(proof, row, settled(1)).state).toBe("mismatch");

    const pay: ProofRow = { kind: "hsp_payment", chainId: s.chainId, tx, flowId: "flow_1" };
    const transfer = (to: Address) => receipt(tx, [log(s.token.address, "Transfer", { from: A(3), to, value: 100_000n })]);
    expect(judge(withSettlement, pay, transfer(s.address))).toEqual({ state: "success", what: "0.1 USDC into the escrow" });
    expect(judge(withSettlement, pay, transfer(A(9))).state).toBe("mismatch");
    expect(rowLabel(pay)).toBe("Escrow deposit");
    const direct = log(s.address, "Deposited", { orderId: H(1), buyer: A(3), seller: A(4), amount: 100_000n, promiseHash: H(7), deadline: 1n });
    expect(judge(withSettlement, pay, receipt(tx, [...transfer(s.address).logs, direct])).state).toBe("mismatch");

    const reg: ProofRow = { kind: "register", chainId: s.chainId, tx };
    const registered = receipt(tx, [log(s.address, "Registered", { orderId: H(1), buyer: A(3), seller: A(4), amount: 100_000n, promiseHash: H(7), deadline: 1n })]);
    expect(judge(withSettlement, reg, registered).state).toBe("success");
  });

  it("says HSP is simulated only where it is, and never that it waits for HSP's permission", () => {
    const nothing: ProofFile = { ...proof, rows: [deploy] };
    const reasons = (live: boolean) => sections(nothing, live).flatMap((s) => s.slots.flatMap((x) => (x.row ? [] : [`${x.label}: ${x.reason}`]))).join("\n");
    expect(reasons(false)).toContain("HSP payment: HSP is simulated in this deployment, and every card says so.");
    expect(reasons(true)).toContain("HSP payment: No HSP payment is listed yet.");
    expect(reasons(true)).not.toMatch(/simulated/i);
    for (const live of [false, true]) expect(reasons(live)).not.toMatch(/allowed|access/i);
  });

  it("a none-yet line gives way to a listed row, and only to one of its kind", () => {
    const none = (file: ProofFile) => sections(file, false).flatMap((s) => s.slots.filter((x) => !x.row).map((x) => x.label));
    expect(none(proof)).toEqual([]);
    expect(none({ ...proof, rows: proof.rows.filter((r) => r.kind !== "record") })).toEqual(["Verdict and TCA recorded"]);
    expect(none({ ...proof, rows: proof.rows.filter((r) => r.verdict !== "refund") })).toEqual(["Settled: refund (the buyer is paid back)"]);
    expect(none({ ...proof, rows: [deploy, approve1, swap1] })).toEqual([
      "Verdict and TCA recorded",
      "HSP payment",
      "Settlement escrow deployed",
      "Payment registered in the escrow",
      "Settled: buy (the seller is paid)",
      "Settled: partial (the fee is split)",
      "Settled: refund (the buyer is paid back)",
    ]);
    const more: ProofFile = { ...withSettlement, rows: [...proof.rows, { kind: "record", chainId: 177, tx }, { kind: "settle", chainId: 11155111, tx, verdict: "refund" }] };
    expect(none(more)).not.toContain("Verdict and TCA recorded");
    expect(none(more)).not.toContain("Settled: refund (the buyer is paid back)");
    expect(none({ ...more, rows: more.rows.filter((r) => r.verdict !== "buy") })).toContain("Settled: buy (the seller is paid)");
    expect(none({ ...proof, rows: [approve1] })).toContain("Swap");
  });
});

describe("proof.json", () => {
  it("refuses a bad line at build time", () => {
    const add = (row: unknown) => () => parseProof({ ...raw, rows: [...raw.rows, row] });
    expect(add({ kind: "swap", chainId: 8453, tx: "0x12" })).toThrow("bad hash");
    expect(add({ kind: "swap", chainId: 177, tx: H(1) })).toThrow("wrong chain");
    expect(add({ kind: "bought", chainId: 8453, tx: H(1) })).toThrow("unknown kind");
    expect(add({ kind: "settle", chainId: 1, tx: H(1), verdict: "buy" })).toThrow("wrong chain");
    expect(add({ kind: "settle", chainId: 11155111, tx: H(1) })).toThrow("settle without a verdict");
    expect(add({ kind: "hsp_payment", chainId: 11155111, tx: H(1) })).toThrow("payment without a flow id");
    expect(add({ kind: "hsp_payment", chainId: 11155111, tx: H(1), flowId: "f" })).toThrow("payment without a run name");
    const noEscrow = { ...raw, settlement: null, rows: [{ kind: "settle", chainId: 11155111, tx: H(1), verdict: "buy" }] };
    expect(() => parseProof(noEscrow)).toThrow("wrong chain");
    expect(add(raw.rows[0])).toThrow("listed twice");
  });

  it("links only to explorers it knows", () => {
    expect(explorerUrl(177, "tx", deploy.tx)).toBe(`https://hsk.blockscout.com/tx/${deploy.tx}`);
    expect(explorerUrl(8453, "tx", swap1.tx)).toBe(`https://base.blockscout.com/tx/${swap1.tx}`);
    expect(explorerUrl(999, "tx", swap1.tx)).toBeNull();
  });

  it("cuts amounts instead of rounding them up", () => {
    expect(units(1_999_999n, 6, 2)).toBe("1.99");
    expect(units(4_000_000n, 6)).toBe("4");
  });
});

// ------------------------------------------------------------------ reading

type Answers = { chainId?: (url: string) => string; receipt?: (hash: string, url: string) => unknown; tx?: (hash: string, url: string) => unknown; verified?: unknown; logs?: unknown };

function fakeFetch(a: Answers = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/logs?topic=")) return Response.json(a.logs ?? { items: [], next_page_params: null });
    if (url.includes("blockscout")) return Response.json(a.verified ?? { hash: proof.record.address, is_verified: true, name: "BestExecutionEscrow" });
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: string[] };
    const result: Record<string, () => unknown> = {
      eth_chainId: () => a.chainId?.(url) ?? (url.includes("hsk") ? "0xb1" : url.includes("sepolia") ? "0xaa36a7" : "0x2105"),
      eth_getTransactionReceipt: () => (a.receipt ? a.receipt(params[0], url) : real[params[0]]),
      eth_getTransactionByHash: () => (a.tx ? a.tx(params[0], url) : null),
      eth_getBlockByNumber: () => ({ timestamp: "0x692c0000" }),
      eth_getCode: () => "0x6080",
    };
    return Response.json({ jsonrpc: "2.0", id: 1, result: result[method]() });
  });
}

const read = (f: ReturnType<typeof fakeFetch>, env = {}) => readProof({ env, fetch: f as unknown as typeof fetch, retryWaitsMs: [0, 0], now: () => new Date("2026-12-01T00:00:00Z") });
const stateOf = (r: ProofReport, row: ProofRow) => r.rows[rowKey(row)].state;

describe("reading the chains", () => {
  it("reads every line and the contract", async () => {
    const r = await read(fakeFetch());
    expect(proof.rows.map((row) => stateOf(r, row))).toEqual(proof.rows.map(() => "success"));
    expect(r.contract).toEqual({ hasCode: true, source: { verified: true, name: "BestExecutionEscrow" }, records: { count: 0, more: false } });
    expect(r.complete).toBe(true);
  });

  it("counts only this contract's Recorded events", async () => {
    const recorded = encodeEventTopics({ abi: EVENTS, eventName: "Recorded" })[0];
    const items = [
      { address: { hash: proof.record.address }, topics: [recorded, H(1)] },
      { address: { hash: A(9) }, topics: [recorded] },
      { address: { hash: proof.record.address }, topics: [H(2)] },
    ];
    const r = await read(fakeFetch({ logs: { items, next_page_params: { index: 1 } } }));
    expect(r.contract.records).toEqual({ count: 1, more: true });
  });

  it("a node on another chain, or one that does not answer, gives not read", async () => {
    const wrong = await read(fakeFetch({ chainId: () => "0x1" }));
    expect(proof.rows.map((row) => stateOf(wrong, row))).toEqual(proof.rows.map(() => "not_read"));
    expect(wrong.contract).toMatchObject({ hasCode: null });
    const down = await read(vi.fn(async () => new Response("no", { status: 503 })) as never);
    expect(proof.rows.map((row) => stateOf(down, row))).toEqual(proof.rows.map(() => "not_read"));
    expect(down.contract).toEqual({ hasCode: null, source: null, records: null });
    expect(down.complete).toBe(false);
  });

  it("a hash the chain does not know is not found", async () => {
    const r = await read(fakeFetch({ receipt: () => null }));
    expect(stateOf(r, swap1)).toBe("not_found");
    expect(r.complete).toBe(false);
  });

  describe("a transaction the node knows but whose receipt it does not serve", () => {
    const PRIMARY = "https://ethereum-sepolia-rpc.publicnode.com";
    const sepolia = proof.rows.filter((r) => r.chainId === 11155111);
    const mined = (hash: string) => ({ hash, blockNumber: "0xbae6fc", from: "0xaa1ad3e8000000000000000000000000000f07ee" });

    it("asks another public node for the receipt when the transaction is in a block", async () => {
      const asked: string[] = [];
      const r = await read(
        fakeFetch({
          receipt: (hash, url) => (asked.push(url), url === PRIMARY && sepolia.some((row) => row.tx === hash) ? null : real[hash]),
          tx: (hash) => ({ ...mined(hash), blockNumber: real[hash].blockNumber }),
        }),
      );
      expect(proof.rows.map((row) => stateOf(r, row))).toEqual(proof.rows.map(() => "success"));
      expect(new Set(asked.filter((u) => u.includes("sepolia") && u !== PRIMARY)).size).toBe(1);
      expect(r.complete).toBe(true);
    });

    it("says it is in a block without a receipt, never success, when no node serves one", async () => {
      const r = await read(fakeFetch({ receipt: (hash) => (sepolia.some((row) => row.tx === hash) ? null : real[hash]), tx: (hash) => mined(hash) }));
      for (const row of sepolia) expect(r.rows[rowKey(row)]).toMatchObject({ state: "no_receipt", block: 0xbae6fc, at: null });
      expect(r.complete).toBe(false);
      const html = renderToStaticMarkup(<ProofView hspLive file={proof} report={r} />);
      expect(html).not.toMatch(/data-state="pending"/u);
      expect(html.match(/>Success</gu)).toHaveLength(proof.rows.length - sepolia.length);
      expect(html.match(/data-state="no_receipt"/gu)).toHaveLength(sepolia.length);
      expect(html.split('data-state="no_receipt"').slice(1).every((l) => l.split("</li>")[0].includes(">No receipt served<"))).toBe(true);
      expect(html).toContain("block 12,248,828");
    });

    it("does not believe a second node on another chain, nor call that an answer", async () => {
      const r = await read(
        fakeFetch({
          chainId: (url) => (url.includes("hsk") ? "0xb1" : url === PRIMARY ? "0xaa36a7" : url.includes("sepolia") ? "0x1" : "0x2105"),
          receipt: (hash, url) => (url === PRIMARY && sepolia.some((row) => row.tx === hash) ? null : real[hash]),
          tx: (hash) => mined(hash),
        }),
      );
      for (const row of sepolia) expect(stateOf(r, row)).toBe("not_read");
    });

    it("gives not read when the second node does not answer", async () => {
      const f = fakeFetch({ receipt: (hash, url) => (url === PRIMARY && sepolia.some((row) => row.tx === hash) ? null : real[hash]), tx: (hash) => mined(hash) });
      const down = (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes("sepolia") && String(input) !== PRIMARY ? new Response("no", { status: 503 }) : f(input, init)) as typeof fetch;
      const r = await readProof({ env: {}, fetch: down, retryWaitsMs: [0, 0] });
      for (const row of sepolia) expect(stateOf(r, row)).toBe("not_read");
    });

    it("passes over another transaction's receipt, or one in another block, to the next node", async () => {
      const OWN = "https://sepolia.example.org";
      const asked = (bad: (hash: string) => unknown) =>
        readProof({
          env: { HSK_SETTLEMENT_RPC_URL: OWN },
          fetch: fakeFetch({
            receipt: (hash, url) => (url === OWN ? null : url === PRIMARY ? bad(hash) : real[hash]),
            tx: (hash) => ({ ...mined(hash), blockNumber: real[hash]?.blockNumber ?? "0x1" }),
          }) as unknown as typeof fetch,
          retryWaitsMs: [0, 0],
        });
      const other = await asked(() => real[swap1.tx]);
      for (const row of sepolia) expect(stateOf(other, row)).toBe("success");
      const moved = await asked((hash) => ({ ...real[hash], blockNumber: "0x2" }));
      for (const row of sepolia) expect(stateOf(moved, row)).toBe("success");
    });

    it("gives not read for an answer that is not a transaction", async () => {
      const r = await read(fakeFetch({ receipt: () => null, tx: () => ({ blockNumber: "0x1" }) }));
      expect(proof.rows.map((row) => stateOf(r, row))).toEqual(proof.rows.map(() => "not_read"));
    });

    it("is pending only while the transaction is in no block", async () => {
      const r = await read(fakeFetch({ receipt: () => null, tx: (hash) => ({ hash, blockNumber: null }) }));
      expect(proof.rows.map((row) => stateOf(r, row))).toEqual(proof.rows.map(() => "pending"));
      expect(renderToStaticMarkup(<ProofView hspLive file={proof} report={r} />)).toMatch(/data-state="pending"[^]*?>Not mined yet</u);
    });

    it("does not take another transaction's answer", async () => {
      const r = await read(fakeFetch({ receipt: () => null, tx: () => mined(H(7)) }));
      expect(proof.rows.map((row) => stateOf(r, row))).toEqual(proof.rows.map(() => "mismatch"));
    });
  });

  it("retries a rate-limited answer, and stops at the deadline", async () => {
    const ok = fakeFetch();
    const limited = new Set<string>();
    const flaky = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("Receipt") && !limited.has(body.split("params")[1])) {
        limited.add(body.split("params")[1]);
        return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32016, message: "over rate limit" } });
      }
      return ok(input, init);
    });
    const r = await read(flaky as never);
    expect(proof.rows.map((row) => stateOf(r, row))).toEqual(proof.rows.map(() => "success"));

    const hang = (_: unknown, init?: RequestInit) => new Promise<Response>((_, no) => init?.signal?.addEventListener("abort", () => no(new Error("aborted"))));
    const started = Date.now();
    const stuck = await readProof({ env: {}, fetch: hang as typeof fetch, retryWaitsMs: [0, 0], deadlineMs: 50 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(proof.rows.map((row) => stateOf(stuck, row))).toEqual(proof.rows.map(() => "not_read"));
  });

  it("reads a settlement line from the public Sepolia node unless another is set", async () => {
    const file: ProofFile = { ...withSettlement, rows: [{ kind: "register", chainId: 11155111, tx: H(1) }] };
    const urls: string[] = [];
    const f = (async (input: RequestInfo | URL) => (urls.push(String(input)), Response.json({ jsonrpc: "2.0", id: 1, result: "0xaa36a7" }))) as typeof fetch;
    await readProof({ env: { HSK_SETTLEMENT_RPC_URL: "not a url" }, fetch: f, file, retryWaitsMs: [] });
    expect(urls).toContain("https://ethereum-sepolia-rpc.publicnode.com");
  });

  it("another address in the explorer's answer does not count as verified", async () => {
    const r = await read(fakeFetch({ verified: { hash: A(9), is_verified: true } }));
    expect(r.contract.source).toBeNull();
    // A name is taken only from a verified answer.
    const unverified = await read(fakeFetch({ verified: { hash: proof.record.address, is_verified: false, name: "BestExecutionEscrow" } }));
    expect(unverified.contract.source).toEqual({ verified: false, name: null });
    expect(renderToStaticMarkup(<ProofView hspLive={false} file={proof} report={unverified} />)).not.toContain("BestExecutionEscrow");
  });

  it("shares one report for a minute, and only ten seconds when a read failed", async () => {
    let t = 0;
    let complete = true;
    const load = vi.fn(async () => ({ complete }) as ProofReport);
    const get = createProofCache(load, () => t);
    await Promise.all([get(), get()]);
    t = 59_000;
    await get();
    expect(load).toHaveBeenCalledTimes(1);
    complete = false;
    t = 61_000;
    await get();
    t = 72_000;
    await get();
    expect(load).toHaveBeenCalledTimes(3);
  });
});

/** The text of each list item under "Reading this page". */
function statements(html: string): string[] {
  const list = html.slice(html.indexOf("Reading this page"));
  return [...list.matchAll(/<li>(.*?)<\/li>/gsu)].map((m) => m[1].replace(/<[^>]+>/gu, ""));
}

describe("the page", () => {
  it("links every line, and marks what does not exist as none yet", async () => {
    const html = renderToStaticMarkup(<ProofView hspLive={false} file={proof} report={await read(fakeFetch())} />);
    for (const row of proof.rows) expect(html).toContain(`href="${explorerUrl(row.chainId, "tx", row.tx)}"`);
    expect(html).toContain("verified as BestExecutionEscrow");
    expect(html.match(/>Success</gu)).toHaveLength(proof.rows.length);
    expect(html).not.toMatch(/data-state="none"/u);
    expect(html).toContain("4 USDC → 0.002420037 WETH on Uniswap v3");
    expect(html).not.toMatch(/href="\/(reactive|xlayer|cmc|ethglobal|swap|card)?"/u);
  });

  it("says none yet for a verdict only while no settlement with it is listed", async () => {
    const NONE = "No settlement with this verdict is listed yet.";
    const page = async (file: ProofFile) => renderToStaticMarkup(<ProofView hspLive file={file} report={await read(fakeFetch())} />);
    const line = (html: string, label: string) => html.split("<li").find((l) => l.includes(label)) ?? "";
    const html = await page(proof);
    expect(html).not.toContain(NONE);
    const refund = line(html, "Settled: refund (the buyer is paid back)");
    expect(refund).toContain("Seller 0, buyer 0.100021 USDC");
    expect(refund).toContain("0xb98ff311");
    expect(refund).toContain("Live order 3");
    expect(refund).toContain(">Success<");
    // Without it the page says none yet again, for that verdict only.
    const without = await page({ ...proof, rows: proof.rows.filter((r) => r.verdict !== "refund") });
    expect(without.split(NONE)).toHaveLength(2);
    expect(line(without, "Settled: refund (the buyer is paid back)")).toContain(NONE);
  });

  it("says which lines are on a test network, and what was simulated and what was not", async () => {
    const html = renderToStaticMarkup(<ProofView hspLive file={proof} report={await read(fakeFetch())} />);
    // One mark on each Sepolia line, none on a HashKey Chain or Base line.
    expect(html.match(/>testnet</gu)).toHaveLength(10);
    expect(html).toContain("Ethereum Sepolia");
    expect(html).toContain("testnet");
    const lines = html.split("<li");
    for (const row of proof.rows) expect(lines.filter((l) => l.includes(row.tx)).every((l) => l.includes(">testnet<") === (row.chainId === 11155111)), row.tx).toBe(true);
    expect(html).toMatch(/Run 1 and Run 2[^<]*their HSP payment was simulated/u);
    // The three orders, and only they, are said to be real HSP payments.
    const orders = statements(html).filter((l) => /Live order/u.test(l));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatch(/Live order 1, Live order 2 and Live order 3 were paid/u);
    expect(orders[0]).toMatch(/HSP’s QA environment/u);
    expect(orders[0]).toMatch(/our own test wallet and not by a user/u);
    expect(orders[0]).toMatch(/demo sellers we run/u);
    expect(orders[0]).toMatch(/why it differs is not known to us/u);
    expect(orders[0]).not.toMatch(/Run [12]/u);
    // Nothing is said to be on a mainnet, recorded, or always so.
    expect(html).not.toMatch(/mainnet/iu);
    expect(orders[0]).not.toMatch(/no record on HashKey Chain is listed/iu);
    // Without a record it says so.
    const unrecorded = renderToStaticMarkup(<ProofView hspLive file={{ ...proof, rows: proof.rows.filter((r) => r.kind !== "record") }} report={await read(fakeFetch())} />);
    expect(statements(unrecorded).find((l) => /Live order/u.test(l))).toMatch(/So far no record on HashKey Chain is listed/u);
    expect(html).not.toMatch(/HSP is simulated in this deployment/u);
  });

  it("names the orders that are listed, and only them, and keeps its word for one, two or three", async () => {
    const pay = orderRows("Live order 1")[0];
    const at = async (n: number, extra: ProofRow[] = []) => {
      const rows = [...proof.rows.filter((r) => !r.run?.startsWith("Live order")), ...Array.from({ length: n }, (_, i) => ({ ...pay, tx: H(0x1000 + i), run: `Live order ${i + 1}` })), ...extra];
      return statements(renderToStaticMarkup(<ProofView hspLive file={{ ...proof, rows }} report={await read(fakeFetch())} />)).filter((l) => /Live order/u.test(l));
    };
    expect(await at(0)).toEqual([]);
    expect((await at(1))[0]).toMatch(/Live order 1 was paid/u);
    expect((await at(1))[0]).toMatch(/for a route of a demo seller we run/u);
    expect((await at(2))[0]).toMatch(/Live order 1 and Live order 2 were paid/u);
    expect((await at(3))[0]).toMatch(/Live order 1, Live order 2 and Live order 3 were paid/u);
    // A run with no HSP payment of its own is not a live order, whatever its other lines are called.
    const swapOnly = { ...proof.rows.find((r) => r.kind === "swap")!, tx: H(0x2000), run: "Live order 9" };
    expect((await at(1, [swapOnly]))[0]).not.toMatch(/Live order 9/u);
    // The date, the amounts and the split belong to the lines, not to this sentence.
    for (const n of [1, 2, 3]) expect((await at(n))[0]).not.toMatch(/December|0\.1000|partial|buy/u);
  });

  it("does not say an order is unrecorded once a record is listed", async () => {
    const file: ProofFile = { ...proof, rows: [...proof.rows, { kind: "record", chainId: 177, tx: H(0xabc) }] };
    const html = renderToStaticMarkup(<ProofView hspLive file={file} report={await read(fakeFetch())} />);
    expect(html).not.toMatch(/no record/iu);
  });

  it("shows no success when nothing could be read", async () => {
    const html = renderToStaticMarkup(<ProofView hspLive={false} file={proof} report={await read(vi.fn(async () => new Response("no", { status: 503 })) as never)} />);
    expect(html).not.toContain(">Success<");
    expect(html.match(/>Not read</gu)).toHaveLength(proof.rows.length);
  });
});
