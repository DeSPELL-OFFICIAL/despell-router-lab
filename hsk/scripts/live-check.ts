/*
  One live run against Base mainnet and the public vendor APIs, nothing sent:
  the seller commits for each scene, the buyer checks, and the verdict draft is
  printed. Uses BASE_RPC_URL if set, else the public endpoint.

    node scripts/live-check.ts [good|partial|bad ...] [--amount 5] [--record test/fixtures/recorded-block.json]

  --record saves the exact vendor routes and the eth_simulateV1 answers of the
  first scene, so test/recorded-block.test.ts can replay the comparison offline.
*/

import { writeFileSync } from "node:fs";
import { getAddress } from "viem";
import { buyerCheck, soldJudgement } from "../src/buyer.ts";
import { DEFAULT_BASE_RPC_URL, ROUTE_FEE_RAW } from "../src/constants.ts";
import { isScene, type Scene } from "../src/commitment.ts";
import { rpcCall, type Fetch, type RpcOptions } from "../src/rpc.ts";
import { sellerCommit } from "../src/seller.ts";
import { verdictDraft } from "../src/verdict.ts";

const argv = process.argv.slice(2);
const scenes: Scene[] = argv.filter(isScene);
const amountAt = argv.indexOf("--amount");
const amount = BigInt(Math.round(Number(amountAt >= 0 ? argv[amountAt + 1] : "5") * 1e6));
const recordAt = argv.indexOf("--record");
const recordPath = recordAt >= 0 ? argv[recordAt + 1] : null;

/** Query strings are kept as an object, not in the URL (a URL with long query values reads like a key to secret scanners). */
type Exchange = { url: string; query: Record<string, string>; method: string; request: unknown; response: unknown };
const exchanges: Exchange[] = [];

/** fetch that keeps every RPC and vendor exchange, for --record. */
const recordingFetch: Fetch = async (input, init) => {
  const response = await fetch(input, init);
  const text = await response.text();
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* keep text */
  }
  const u = new URL(url);
  exchanges.push({
    url: `${u.origin}${u.pathname}`,
    query: Object.fromEntries(u.searchParams),
    method: init?.method ?? "GET",
    request: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    response: parsed,
  });
  return new Response(text, { status: response.status, headers: response.headers });
};

/** Keeps only what readSimulation reads from each eth_simulateV1 block (status, gas, logs, error). */
function slim(list: Exchange[]): Exchange[] {
  return list.map((e) => {
    const req = e.request as { method?: string } | null;
    const res = e.response as { result?: unknown } | null;
    if (req?.method !== "eth_simulateV1" || !res || !Array.isArray(res.result)) return e;
    const result = (res.result as { number?: string; calls?: Record<string, unknown>[] }[]).map((block) => ({
      number: block.number,
      calls: (block.calls ?? []).map((call) => ({
        status: call.status,
        gasUsed: call.gasUsed,
        ...(call.error ? { error: call.error } : {}),
        logs: ((call.logs as { address: string; topics: string[]; data: string }[]) ?? []).map(({ address, topics, data }) => ({ address, topics, data })),
      })),
    }));
    return { ...e, response: { ...res, result } };
  });
}

const rpc: RpcOptions = { url: process.env.BASE_RPC_URL || DEFAULT_BASE_RPC_URL, fetch: recordPath ? recordingFetch : undefined };
const vendorOptions = { fetch: recordPath ? recordingFetch : undefined, lifiApiKey: process.env.LIFI_API_KEY || undefined };
const router = getAddress("0x0000000000000000000000000000000000000000");

const chainId = await rpcCall<string>(rpc, "eth_chainId", []);
console.log(`RPC chain ${BigInt(chainId)}`);

for (const scene of scenes.length > 0 ? scenes : (["good", "partial", "bad"] as Scene[])) {
  exchanges.length = 0;
  const sold = await sellerCommit({ sellAmount: amount, scene, routerAddress: router, ttlSeconds: 600 }, { rpc, vendorOptions });
  if (!sold.ok) {
    console.log(`[${scene}] seller refused: ${sold.error}`, sold.vendorFailures ?? "");
    continue;
  }
  const c = sold.commitment;
  console.log(`[${scene}] block ${c.promise.blockNumber} sold ${c.sold.name} promisedOut ${c.promise.promisedOut} tolerance ${c.promise.toleranceBps} played ${c.scenePlayed}`);
  for (const row of c.sellerRanking) console.log(`    seller  ${row.name.padEnd(24)} ${String(row.out).padStart(20)} ${String(row.diffBps).padStart(6)} ${row.verdict}`);
  if (sold.vendorFailures.length) console.log("    seller vendor failures", sold.vendorFailures);
  const checked = await buyerCheck(c, { rpc, vendorOptions });
  if (!checked.ok) {
    console.log(`[${scene}] buyer refused: ${checked.error}`);
    continue;
  }
  const k = checked.check;
  for (const row of k.rows) console.log(`    buyer   ${(row.sold ? "* " : "  ") + row.name.padEnd(22)} ${String(row.out).padStart(20)} ${String(row.diffBps).padStart(6)} ${row.verdict}${row.revert ? ` (${row.revert.slice(0, 50)})` : ""}`);
  if (k.vendorFailures.length) console.log("    buyer failures", k.vendorFailures);
  const draft = verdictDraft(soldJudgement(k), ROUTE_FEE_RAW);
  console.log(
    `[${scene}] sold ${k.sold.rawVerdict} ${k.sold.diffBps} bps (seller routes ${k.sold.sellerDiffBps}, judged ${k.sold.judgedDiffBps})${k.sold.noiseBand ? " (noise band)" : ""} -> ${draft.kind} share ${draft.sellerShareBps}`,
  );
  if (recordPath) {
    writeFileSync(recordPath, `${JSON.stringify({ scene, amount: amount.toString(), commitment: c, exchanges: slim(exchanges) }, null, 1)}\n`);
    console.log(`recorded ${exchanges.length} exchanges to ${recordPath}`);
    break;
  }
}
