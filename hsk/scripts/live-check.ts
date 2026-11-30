/*
  One live run against Base mainnet and the public vendor APIs, nothing sent: the three sellers make their offers, the
  agent's rule picks, and the buyer checks each seller's sale. Uses BASE_RPC_URL if set, else the public endpoint.

    node scripts/live-check.ts [alder|birch|cedar ...] [--amount 5] [--record test/fixtures/recorded-block.json]

  --record saves the exact vendor routes and the eth_simulateV1 answers of the round and of the first seller's check
  named, so test/recorded-block.test.ts can replay the comparison offline.
*/

import { writeFileSync } from "node:fs";
import { getAddress } from "viem";
import { askBuyerQuotes, buyerCheck, sealBuyerQuotes, soldJudgement } from "../src/buyer.ts";
import { DEFAULT_BASE_RPC_URL, ROUTE_FEE_RAW } from "../src/constants.ts";
import { rpcCall, type Fetch, type RpcOptions } from "../src/rpc.ts";
import { offerCommitment, sellerRound } from "../src/seller.ts";
import { isSellerId, pickSeller, SELLER_IDS, SELLER_SOURCES, type SellerId } from "../src/sellers.ts";
import { verdictDraft } from "../src/verdict.ts";

const argv = process.argv.slice(2);
const sellers: SellerId[] = argv.filter(isSellerId);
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

// The buyer's own quotes are taken at the same moment; block N comes after both.
const quoting = askBuyerQuotes(amount, { rpc, vendorOptions });
const asked = await sellerRound({ sellAmount: amount, routerAddress: router, ttlSeconds: 600, after: quoting }, { rpc, vendorOptions });
if (!asked.ok) {
  console.log(`no round: ${asked.error}`, asked.vendorFailures ?? "");
  process.exit(1);
}
const { round } = asked;
if (asked.vendorFailures.length) console.log("    vendor failures", asked.vendorFailures);
for (const o of round.offers) console.log(`[${o.sellerId}] ${SELLER_SOURCES[o.sellerId]} block ${round.blockNumber} promisedOut ${o.promise.promisedOut} tolerance ${o.promise.toleranceBps} sells ${o.sold.name}`);
if (round.absent.length) console.log("no offer from", round.absent);
const sealed = await sealBuyerQuotes(await quoting, amount, round.blockNumber, { rpc, vendorOptions });
if (!sealed.ok) {
  console.log(`no check possible, so no offer: ${sealed.error}`);
  process.exit(1);
}
console.log("the agent picks", pickSeller(round.offers.map((o) => o.sellerId), round.blockHash));

for (const sellerId of sellers.length > 0 ? sellers : SELLER_IDS) {
  const offer = round.offers.find((o) => o.sellerId === sellerId);
  if (!offer) continue;
  const commitment = offerCommitment(offer, round);
  const checked = await buyerCheck(commitment, sealed.quotes, { rpc, vendorOptions });
  if (!checked.ok) {
    console.log(`[${sellerId}] buyer refused: ${checked.error}`);
    continue;
  }
  const k = checked.check;
  for (const row of k.rows) console.log(`    buyer   ${(row.sold ? "* " : "  ") + row.name.padEnd(22)} ${String(row.out).padStart(20)} ${String(row.diffBps).padStart(6)} ${row.verdict}${row.revert ? ` (${row.revert.slice(0, 50)})` : ""}`);
  if (k.vendorFailures.length) console.log("    buyer failures", k.vendorFailures);
  const draft = verdictDraft(soldJudgement(k), ROUTE_FEE_RAW);
  console.log(
    `[${sellerId}] promise ${k.promise.kept ? "kept" : `broken (${k.promise.shortBps} bps)`}, sold ${k.sold.rawVerdict} ${k.sold.diffBps} bps (measured routes ${k.sold.sellerDiffBps}, judged ${k.sold.judgedDiffBps})${k.sold.noiseBand ? " (noise band)" : ""} -> ${draft.kind} share ${draft.sellerShareBps}`,
  );
  if (recordPath) {
    writeFileSync(recordPath, `${JSON.stringify({ amount: amount.toString(), commitment, exchanges: slim(exchanges) }, null, 1)}\n`);
    console.log(`recorded ${exchanges.length} exchanges to ${recordPath}`);
    break;
  }
}
