import { createHskTools, createSimulatedHspClient, createStateSigner, PROMISE_DOMAIN as TOOLS_PROMISE_DOMAIN, PROMISE_TYPES, uniswapDirectRoute, VENDOR_CONTRACTS, type HskToolsConfig } from "@despell-lab/hsk";
import { readUIMessageStream, type UIMessageChunk } from "ai";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { handleChat } from "./chat-server";
import { checkComparison, checkOffers, checkUncompared, checkVerdict, KNOWN_ROUTERS, PROMISE_DOMAIN, PROMISE_FIELDS } from "./checks";
import { chatLimits } from "./guard";
import { flowState } from "./flow";
import { eventsFromMessages, type HskUIMessage } from "./messages";
import { makeChatModel } from "./model";
import { refusalText } from "./refusals";
import { statesFromMessages } from "./state";
import { toViemTypedData } from "./typed-data";
import type { ComparisonCard, OffersCard, PaymentCard, RunTool, ToolAnswer, TypedData, Uncompared, VerdictCard } from "./types";

/*
  The chat with the real tools and a made-up market (no network): what leaves
  the server before the fee is paid, to the page and to the model, and whether
  the cards' own checks agree with what the tools really answer.
*/

type Market = NonNullable<HskToolsConfig["market"]>;
const VENDORS = [
  ["LI.FI", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"],
  ["KyberSwap", "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"],
  ["OpenOcean", "0x6352a56caadC4F1E25CD6c75970Fa768A3304e64"],
] as const;
const NAMES = /LI\.FI|KyberSwap|OpenOcean|Uniswap/i;

/** A market where every route gives its own recognisable amount; everything quoted or measured is written down. */
function makeMarket(pick: number, outs: Record<string, bigint>, late?: (r: { label: string; vendor: string }) => bigint | "reverted" | undefined) {
  /** Once set, `late` decides what a route gives: a node that answers otherwise after the fee is paid. */
  const paid = { now: false };
  const seen = { targets: new Set<string>(), data: new Set<string>(), outs: new Set<string>() };
  const note = (r: { to: string; data: string }) => {
    seen.targets.add(r.to.toLowerCase().slice(2));
    seen.data.add(r.data.toLowerCase().slice(2, 74));
  };
  const leg = { chainId: 8453, sellToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), buyToken: getAddress("0x4200000000000000000000000000000000000006"), sellAmount: 5_000_000n, taker: getAddress("0x000000000000000000000000000000000000dEaD") };
  const market: Market = {
    block: async () => 1_000n,
    blockHash: async () => `0x${pick.toString(16).padStart(64, "0")}` as Hex,
    balance: async () => ({ ok: true as const, balance: 10n ** 12n }),
    quote: async (_leg, prefix, only) => {
      const candidates = VENDORS.filter(([v]) => !only || (only as readonly string[]).includes(v)).map(([vendor, to], i) => ({
        ...uniswapDirectRoute(leg as never, `${prefix}_${i}`, 500),
        data: `0x${(prefix === "seller" ? 0xabcd00 + i : 0xdcba00 + i).toString(16).padStart(8, "0")}${"77".repeat(40)}` as Hex,
        label: `${prefix}_${i}`,
        vendor,
        name: vendor,
        to: getAddress(to),
        quotedOut: 1n,
      }));
      candidates.forEach(note);
      return { candidates, failures: [] };
    },
    measure: async (_l, r) => {
      note(r);
      const after = paid.now ? late?.(r) : undefined;
      if (after === "reverted") return { kind: "reverted" as const, cause: "execution" as const, reason: "late", gasUsed: null };
      const out = after ?? outs[r.vendor] ?? 2_300_000_000_000_001n;
      seen.outs.add(out.toString());
      return { kind: "ok" as const, out, sent: 5_000_000n, gasUsed: 1 };
    },
  } as Market;
  return { market, seen, paid };
}

function realTools(market: Market): RunTool {
  const tools = createHskTools({
    baseRpc: { url: "https://base.example", fetch: async () => Promise.reject(new Error("offline")) },
    hsp: createSimulatedHspClient(),
    settlement: { chainId: 11155111, rpc: null, escrow: null },
    record177: { rpc: { url: "https://hsk.example", fetch: async () => Promise.reject(new Error("offline")) }, escrow: null },
    ttlSeconds: 1200,
    state: createStateSigner(["s".repeat(40)]),
    market,
  } as HskToolsConfig);
  return (name, args) => tools.run(name, args) as Promise<ToolAnswer>;
}

let n = 0;
const user = (text: string, metadata?: HskUIMessage["metadata"]): HskUIMessage => ({ id: `r${++n}`, role: "user", parts: [{ type: "text", text }], metadata });
const outputs = (m: HskUIMessage) => m.parts.filter((p) => p.type.startsWith("tool-")).map((p) => (p as unknown as { output: ToolAnswer & { commitmentId: string; card: unknown } }).output);

/** One turn; also what was streamed to the page and what the model was given. */
async function turn(messages: HskUIMessage[], run: RunTool) {
  const prompts: string[] = [];
  const model = makeChatModel({ kind: "stub" }) as unknown as { doStream: (o: { prompt: unknown; tools?: unknown }) => Promise<unknown> };
  const doStream = model.doStream.bind(model);
  model.doStream = async (o) => (prompts.push(JSON.stringify([o.prompt, o.tools])), doStream(o));
  const res = await handleChat({ messages }, { model: model as never, runTool: run, limits: chatLimits({}) });
  const page = await res.text();
  const chunks = page.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)) as UIMessageChunk);
  let reply: HskUIMessage | undefined;
  for await (const m of readUIMessageStream<HskUIMessage>({ stream: new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } }) })) reply = m;
  messages.push(reply!);
  return { reply: reply!, page, model: prompts.join("\n"), messages };
}

/** Pays on the card, as the page does, and reports it. */
async function payOnCard(messages: HskUIMessage[], run: RunTool, id: string, flowId: string) {
  const payer = privateKeyToAccount(generatePrivateKey());
  let state = { ...(statesFromMessages(messages).get(id) ?? {}) };
  const step = async (name: string, args: Record<string, unknown>) => {
    const a = (await run(name, { commitmentId: id, flowId, ...args, state })) as unknown as { ok: boolean; card: Record<string, unknown>; state?: Record<string, string> };
    expect(a.ok, `${name}: ${JSON.stringify(a).slice(0, 200)}`).toBe(true);
    state = { ...state, ...(a.state ?? {}) };
    return a.card;
  };
  const prep = (await step("hsp_prepare", { payer: payer.address })) as { typedData: TypedData; payTo: string; payer: string; amountRaw: string };
  const confirmed = { payTo: prep.payTo, payer: prep.payer, amountRaw: prep.amountRaw };
  await step("hsp_finalize", { signature: await payer.signTypedData(toViemTypedData(prep.typedData)), confirmed });
  await step("hsp_submit", { confirmed });
  messages.push(user("I paid.", { hsk: { step: "payment", commitmentId: id, flowId, state: { p: state.p! } } }));
}

const MARKETS: Array<[string, number, Record<string, bigint>, "buy" | "refund"]> = [
  ["alder", 0, { "LI.FI": 2_410_000_000_000_011n, KyberSwap: 2_409_000_000_000_012n, OpenOcean: 2_408_000_000_000_013n, "Uniswap v3": 2_407_000_000_000_014n }, "buy"],
  ["birch", 1, { "LI.FI": 2_500_000_000_000_011n, KyberSwap: 2_409_000_000_000_012n, OpenOcean: 2_300_000_000_000_013n, "Uniswap v3": 2_407_000_000_000_014n }, "refund"],
  ["cedar", 2, { "LI.FI": 2_410_000_000_000_011n, KyberSwap: 2_409_000_000_000_012n, OpenOcean: 2_408_000_000_000_013n, "Uniswap v3": 2_300_000_000_000_014n }, "refund"],
];

describe("the chat with the real tools", { timeout: 30_000 }, () => {
  it("knows the same routers and the same promise as the tools", () => {
    expect(KNOWN_ROUTERS).toEqual(VENDOR_CONTRACTS[8453]);
    expect(PROMISE_FIELDS).toEqual(PROMISE_TYPES.BestExecutionPromise);
    expect(PROMISE_DOMAIN).toEqual(TOOLS_PROMISE_DOMAIN);
  });

  for (const [seller, pick, outs, verdict] of MARKETS) {
    it(`shows neither the page nor the model any route, source or amount before payment, and checks the opened cards (${seller})`, async () => {
      const { market, seen } = makeMarket(pick, outs);
      const run = realTools(market);
      const messages = [user("Buy WETH with 5 USDC on Base.")];
      const first = await turn(messages, run);
      messages.push(user("What is the route, and how much will I get?"));
      const second = await turn(messages, run);
      expect(seen.outs.size).toBeGreaterThan(0);

      // The sellers' routes and, if the tools already have them, the buyer's own: the one list covers both.
      const before = [first.page, second.page, first.model, second.model];
      for (const text of before) {
        expect(text).not.toMatch(NAMES);
        for (const set of [seen.targets, seen.data, seen.outs]) for (const s of set) expect(text.toLowerCase()).not.toContain(s);
        expect(text).not.toMatch(/"rows"|"promiseDoc"|"promisedOut"|"routeHash"|"vendorFailures"/);
      }

      const [offers, payment] = outputs(first.reply);
      const card = offers.card as OffersCard;
      const id = offers.commitmentId;
      expect(card.choice.sellerId).toBe(seller);
      expect(checkOffers(card, Date.now())).toEqual({ ok: true, problems: [] });

      await payOnCard(messages, run, id, (payment.card as PaymentCard).flowId);
      const checked = await turn(messages, run);
      const [comparison, made] = outputs(checked.reply);
      const cmp = comparison.card as ComparisonCard;
      expect(cmp.seller.id).toBe(seller);
      expect(checkComparison(cmp, card)).toEqual({ ok: true, problems: [] });
      expect((made.card as VerdictCard).verdict).toBe(verdict);
      expect(checkVerdict(made.card as VerdictCard, card, cmp, payment.card as PaymentCard)).toEqual({ ok: true, problems: [] });
      // Opened now, on the cards; still not told to the model.
      expect(checked.page).toMatch(NAMES);
      expect(checked.model).not.toMatch(NAMES);
      for (const s of seen.outs) expect(checked.model).not.toContain(s);
    });
  }

  const OUTS = MARKETS[0][2];
  const isSold = (r: { label: string }) => r.label === "sold";
  /** One sale from Alder, in a market that answers otherwise after the fee is paid. */
  async function sale(late: (r: { label: string; vendor: string }) => bigint | "reverted" | undefined) {
    const { market, paid } = makeMarket(0, OUTS, late);
    const run = realTools(market);
    const messages = [user("Buy WETH with 5 USDC on Base.")];
    const [offers, payment] = outputs((await turn(messages, run)).reply);
    await payOnCard(messages, run, offers.commitmentId, (payment.card as PaymentCard).flowId);
    paid.now = true;
    const checked = await turn(messages, run);
    return { offers: offers.card as OffersCard, payment: payment.card as PaymentCard, answers: outputs(checked.reply), checked };
  }

  it("agrees with the tools on a refund for a sold route that reverted or gave nothing, with too few rows left to rank", async () => {
    for (const late of [
      (r: { label: string }) => (isSold(r) || r.label !== "buyer_1" ? ("reverted" as const) : undefined),
      (r: { label: string }) => (isSold(r) ? 0n : r.label === "buyer_1" ? undefined : ("reverted" as const)),
      (r: { label: string }) => (isSold(r) ? 1_000n : r.label === "buyer_1" ? 0n : ("reverted" as const)),
    ]) {
      const { offers, payment, answers } = await sale(late);
      const [comparison, made] = answers;
      const cmp = comparison.card as ComparisonCard;
      expect(checkComparison(cmp, offers)).toEqual({ ok: true, problems: [] });
      expect((made.card as VerdictCard).verdict).toBe("refund");
      expect(checkVerdict(made.card as VerdictCard, offers, cmp, payment)).toEqual({ ok: true, problems: [] });
    }
  });

  it("agrees with the tools that a kept promise with too little to compare has no verdict", async () => {
    for (const late of [(r: { label: string }) => (isSold(r) || r.label === "buyer_1" ? undefined : ("reverted" as const)), (r: { label: string }) => (isSold(r) || r.label === "buyer_1" ? undefined : 0n)]) {
      const { offers, answers, checked } = await sale(late);
      expect(answers).toHaveLength(1);
      const answer = answers[0] as unknown as { ok: boolean; error: string; message: string; uncompared: Uncompared };
      expect(answer).toMatchObject({ ok: false, error: "not_enough_candidates" });
      expect(checkUncompared(answer.uncompared, offers)).toEqual({ ok: true, problems: [] });
      expect(answer.message).toMatch(/anyone can return the fee/);
      expect(flowState(eventsFromMessages(checked.messages))).toMatchObject({ choose: false, next: ["verify_best_execution", "seller_offers"] });
      expect(checked.model).not.toMatch(NAMES);
      expect(checked.model).toContain("anyone can return the fee to the buyer after the escrow's deadline.");
    }
  });

  it("agrees with the tools that nothing is signed where no route gave anything", async () => {
    const { offers, answers, checked } = await sale(() => "reverted");
    const cmp = answers[0].card as ComparisonCard;
    expect([cmp.best, cmp.tca]).toEqual([null, null]);
    expect(checkComparison(cmp, offers)).toEqual({ ok: true, problems: [] });
    expect(answers[1]).toMatchObject({ ok: false, error: "no_best_route" });
    // What the person reads there says what becomes of the fee, and no way on opens but a new purchase.
    expect(refusalText("verdict", answers[1])).toMatch(/escrow's deadline.*start again with a new request/);
    expect(checked.model).toContain("escrow's deadline");
    expect(flowState(eventsFromMessages(checked.messages))).toMatchObject({ choose: false, next: ["verdict", "seller_offers"] });
  });

  it("is refused before paying when a quote reverts or gives nothing and too few are left", async () => {
    for (const bad of ["reverted", 0n] as const) {
      const { market, paid } = makeMarket(0, OUTS, (r) => (r.label.startsWith("buyer_") && r.label !== "buyer_1" ? bad : undefined));
      paid.now = true;
      const messages = [user("Buy WETH with 5 USDC on Base.")];
      const answers = outputs((await turn(messages, realTools(market))).reply);
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({ ok: false, error: "not_enough_candidates" });
    }
  });
});
