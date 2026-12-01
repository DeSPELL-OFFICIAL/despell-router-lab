import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { WagmiProvider } from "wagmi";
import { PromptList } from "@/components/landing/chat-landing";
import { makeWagmiConfig } from "@/components/wallet/config";
import { runStubTool } from "@/lib/hsk-chat/stub-tools";
import { toViemTypedData } from "@/lib/hsk-chat/typed-data";
import { SEPOLIA_USDC } from "@/lib/hsk-logos/logos";
import type { ComparisonCard, Hex, OffersCard, PaymentCard, SettleCard, SwapCardValues, TypedData, VerdictCard } from "@/lib/hsk-chat/types";
import { ComparisonView, OffersView, PaymentAmount, PaymentView, settleNote, SettleView, SwapView, VerdictView, type CardContext } from "./cards";
import { HOME_PROMPTS } from "./hsk-chat";

/*
  The logos on the cards. A logo is drawn for a checked value only: a token by its chain and address, a network by its
  chain id, a source by its exact id and the contract its route goes to. The name on the card stays, whatever it is.
*/

const FAKE = "0x00000000000000000000000000000000000000aa" as Hex;
const wallet = privateKeyToAccount(generatePrivateKey());
const payer = wallet.address;
const ctx = (over: Partial<CardContext> = {}): CardContext => ({ reported: false, chatBusy: false, openWallet: () => {}, report: () => {}, account: payer, ...over });
const wrap = (node: ReactNode) =>
  renderToStaticMarkup(
    <WagmiProvider config={makeWagmiConfig()}>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </WagmiProvider>,
  );
const logos = (html: string) => [...html.matchAll(/<img[^>]*data-logo="([a-z]+)"[^>]*>/gu)].map((m) => m[1]);
const row = (html: string, name: string) => html.match(new RegExp(`<div class="ds-flow" data-row="${name}">.*?</div>`, "u"))?.[0] ?? "";
const line = (html: string, text: string) => html.match(/<tr.*?<\/tr>/gu)?.find((t) => t.includes(text)) ?? "";
const words = (html: string) => html.replace(/<[^>]*>/gu, "");

let w: { offers: OffersCard; payment: PaymentCard; comparison: ComparisonCard; verdict: VerdictCard; swap: SwapCardValues };
beforeAll(async () => {
  const c = await runStubTool("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }, undefined, { outcome: "good" });
  if (!c.ok) throw new Error(c.message);
  const commitmentId = c.commitmentId as string;
  let state = { ...(c as { state: Record<string, string> }).state };
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const a = (await runStubTool(name, { commitmentId, ...args, state })) as unknown as Record<string, unknown> & { state?: Record<string, string> };
    state = { ...state, ...(a.state ?? {}) };
    return a;
  };
  const payment = (await run("hsp_pay")).card as PaymentCard;
  const prep = (await run("hsp_prepare", { flowId: payment.flowId, payer })) as { typedData: TypedData };
  const fin = await run("hsp_finalize", { flowId: payment.flowId, signature: await wallet.signTypedData(toViemTypedData(prep.typedData)) });
  await run("hsp_submit", { flowId: payment.flowId, confirmed: fin.confirm });
  await run("hsp_status", { flowId: payment.flowId });
  const comparison = (await run("verify_best_execution")).card as ComparisonCard;
  const verdict = (await run("verdict")).card as VerdictCard;
  const swap = (await run("swap_card", { account: payer })).card as SwapCardValues;
  expect(comparison?.kind, "the walk").toBe("same_block_comparison");
  expect(verdict?.kind, "the walk").toBe("verdict");
  w = { offers: { ...(c.card as OffersCard), commitmentId }, payment, comparison, verdict, swap };
}, 30_000);

describe("a token's logo", () => {
  it("is on the offers card for Base USDC, and on no other address or chain with that name", () => {
    const sends = (sell: Partial<OffersCard["sell"]>, chain = w.offers.chain) => row(renderToStaticMarkup(<OffersView card={{ ...w.offers, chain, sell: { ...w.offers.sell, ...sell } }} />), "sends");
    expect(logos(sends({}))).toEqual(["usdc"]);
    for (const other of [sends({ address: FAKE }), sends({ address: SEPOLIA_USDC }), sends({}, { id: 1, name: "Base" })]) {
      expect(logos(other)).toEqual([]);
      expect(words(other)).toContain("5 USDC");
    }
  });

  it("is on the swap card by what the approval and the promise name, and falls back to letters", () => {
    const draw = (card: Partial<SwapCardValues>, commitment: OffersCard = w.offers) => wrap(<SwapView card={{ ...w.swap, ...card }} ctx={ctx({ commitment, comparison: w.comparison })} />);
    const html = draw({});
    expect(logos(row(html, "sends"))).toEqual(["usdc", "base"]);
    // The network is in the right column, as on the other cards.
    expect(row(html, "sends")).toMatch(/<span class="ds-flow-u"><span class="hsk-net">.*data-logo="base".*Base<\/span><\/span>/u);
    expect(row(html, "sends").match(/<span class="ds-flow-v">.*?<span class="ds-flow-u">/u)?.[0]).not.toContain("Base");
    expect(logos(row(html, "receives"))).toEqual(["weth"]);
    expect(row(html, "sends")).not.toContain("USD</span>");
    const [approve, swap] = w.swap.steps;
    const fakeSell = row(draw({ steps: [{ ...approve, tx: { ...approve.tx, to: FAKE } }, swap] }), "sends");
    expect(logos(fakeSell)).toEqual(["base"]);
    expect(fakeSell).toContain('<span class="ds-logo" aria-hidden="true">USD</span>');
    expect(logos(row(draw({ steps: [] }), "sends"))).toEqual(["base"]);
    const fakeBuy = row(draw({}, { ...w.offers, buy: { ...w.offers.buy, address: FAKE } }), "receives");
    expect(logos(fakeBuy)).toEqual([]);
    expect(fakeBuy).toContain('<span class="ds-logo" aria-hidden="true">WET</span>');
    // A name that is not the promise's does not take its logo.
    expect(logos(row(draw({ receives: { ...w.swap.receives!, token: "WETH2" } }), "receives"))).toEqual([]);
    const elsewhere = draw({ chain: { id: 1, name: "Base" } });
    for (const r of ["sends", "receives"]) expect(logos(row(elsewhere, r)), r).toEqual([]);
  });

  it("is on the payment's amount and the verdict's for the settlement token, said to be test money on a test network", () => {
    const amount = (settlement: Partial<PaymentCard["settlement"]>) => renderToStaticMarkup(<PaymentAmount card={{ ...w.payment, settlement: { ...w.payment.settlement, ...settlement } }} raw="100031" token="USDC" />);
    const test = amount({ chainId: 11155111, token: SEPOLIA_USDC, decimals: 6 });
    expect(logos(test)).toEqual(["usdc"]);
    expect(test).toContain('<strong class="hsk-amount">0.100031 test USDC</strong>');
    const fake = amount({ chainId: 11155111, token: FAKE, decimals: 6 });
    expect(logos(fake)).toEqual([]);
    expect(words(fake)).toContain("0.100031 test USDC");
    const main = amount({ chainId: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 });
    expect(logos(main)).toEqual(["usdc"]);
    expect(words(main)).toContain("0.100031 USDC");
    const verdict = (settlement: Partial<PaymentCard["settlement"]>) =>
      wrap(<VerdictView card={w.verdict} ctx={ctx({ commitment: w.offers, comparison: w.comparison, payment: { ...w.payment, settlement: { ...w.payment.settlement, ...settlement } } })} />);
    const v = verdict({ chainId: 11155111, token: SEPOLIA_USDC });
    for (const r of ["seller gets", "you get back"]) {
      expect(logos(row(v, r)), r).toEqual(["usdc"]);
      expect(words(row(v, r)), r).toContain(" test USDC");
      expect(logos(row(verdict({ token: FAKE }), r)), r).toEqual([]);
    }
    const none = wrap(<VerdictView card={w.verdict} ctx={ctx({ commitment: w.offers, comparison: w.comparison })} />);
    expect(logos(none).filter((l) => l === "usdc")).toEqual([]);
  });
});

describe("a network's logo", () => {
  it("is by its chain id, with the word testnet beside a test network", () => {
    const pays = (settlement: Partial<PaymentCard["settlement"]>) => row(wrap(<PaymentView card={{ ...w.payment, settlement: { ...w.payment.settlement, ...settlement } }} ctx={ctx({ commitment: w.offers })} />), "pays to");
    const sepolia = pays({ chainId: 11155111, name: "Ethereum Sepolia" });
    expect(logos(sepolia)).toEqual(["ethereum"]);
    expect(words(sepolia)).toMatch(/Ethereum Sepolia\s*testnet/u);
    const named = pays({ chainId: 999, name: "Ethereum Sepolia" });
    expect(logos(named)).toEqual([]);
    expect(words(named)).not.toContain("testnet");
    expect(words(pays({ chainId: 8453, name: "Base" }))).not.toContain("testnet");
  });

  it("is on both networks of the settle card, and the amounts it pays are test money", () => {
    const card: SettleCard = {
      kind: "settle_and_record",
      commitmentId: "c_1",
      signer: { address: payer, verified: true },
      settle: { chain: { id: 11155111, name: "Ethereum Sepolia" }, escrow: FAKE, status: "ready", tx: null },
      record: { chain: { id: 177, name: "HashKey Chain" }, escrow: FAKE, status: "waiting_settlement", settlementNetwork: "HSP QA Ethereum Sepolia", settlementTx: null, tx: null },
      mode: { hsp: "live", contracts: { settlement: "deployed", record177: "deployed" } },
      badges: [],
    };
    const html = wrap(<SettleView card={card} ctx={ctx({ verdict: w.verdict })} />);
    expect(logos(row(html, "settle"))).toEqual(["ethereum"]);
    expect(words(row(html, "settle"))).toMatch(/Ethereum Sepolia\s*testnet/u);
    expect(logos(row(html, "record"))).toEqual(["hashkey"]);
    expect(words(row(html, "record"))).not.toContain("testnet");
    // The settlement network is the card's own: another one has its own mark, and no word testnet.
    for (const [id, name, mark] of [[177, "HashKey Chain", ["hashkey"]], [1, "Ethereum", []]] as const) {
      const at = row(wrap(<SettleView card={{ ...card, settle: { ...card.settle, chain: { id, name } } }} ctx={ctx({ verdict: w.verdict })} />), "settle");
      expect(logos(at), String(id)).toEqual(mark);
      expect(words(at), String(id)).not.toContain("testnet");
    }
    const other = wrap(<SettleView card={{ ...card, record: { ...card.record, chain: { id: 133, name: "HashKey Chain" } } }} ctx={ctx({ verdict: w.verdict })} />);
    expect(logos(row(other, "record"))).toEqual([]);
    expect(settleNote(card, w.verdict)).toContain(`${w.verdict.seller.formatted} test USDC to the seller`);
    expect(settleNote({ ...card, settle: { ...card.settle, chain: { id: 1, name: "Ethereum" } } }, w.verdict)).toContain(`${w.verdict.seller.formatted} USDC to the seller`);
  });
});

describe("a source's logo", () => {
  const draw = (card: Partial<ComparisonCard>) => renderToStaticMarkup(<ComparisonView card={{ ...w.comparison, ...card }} ctx={ctx({ commitment: w.offers })} />);

  it("is before the names in the comparison, where there is one for that exact id", () => {
    const html = draw({});
    expect(logos(line(html, "Sold · "))).toEqual(["lifi"]);
    expect(logos(line(html, "KyberSwap · split route"))).toEqual(["kyberswap"]);
    expect(logos(line(html, "OpenOcean · Aerodrome"))).toEqual([]);
    expect(words(line(html, "OpenOcean"))).toContain("OpenOcean · Aerodrome");
    const renamed = draw({ rows: w.comparison.rows.map((r) => ({ ...r, vendor: "li.fi", name: "LI.FI · Uniswap" })) });
    expect(logos(renamed)).toEqual(["lifi"]);
    expect(renamed.match(/<table.*<\/table>/u)?.[0]).not.toContain("data-logo");
  });

  it("is on the sold route and the seller row only when that route goes to the source's known contract", () => {
    expect(logos(row(draw({}), "seller"))).toEqual(["lifi"]);
    const elsewhere = draw({ route: { ...w.comparison.route!, to: FAKE } });
    expect(logos(row(elsewhere, "seller"))).toEqual([]);
    expect(logos(line(elsewhere, "Sold · "))).toEqual([]);
    expect(logos(row(draw({ route: undefined }), "seller"))).toEqual([]);
    expect(words(row(elsewhere, "seller"))).toContain("routes through LI.FI");
  });

  it("is on the swap card's route when the swap goes to the source's known contract", () => {
    const draw = (card: Partial<SwapCardValues>) => row(wrap(<SwapView card={{ ...w.swap, ...card }} ctx={ctx({ commitment: w.offers, comparison: w.comparison })} />), "route");
    expect(logos(draw({}))).toEqual(["lifi"]);
    const [approve, swap] = w.swap.steps;
    expect(logos(draw({ steps: [approve, { ...swap, tx: { ...swap.tx, to: FAKE } }] }))).toEqual([]);
    expect(logos(draw({ route: { vendor: "OpenOcean", name: "LI.FI" } }))).toEqual([]);
  });
});

describe("how a logo is drawn", () => {
  it("is decoration of one size, loaded from the page itself", () => {
    const all = [renderToStaticMarkup(<OffersView card={w.offers} />), wrap(<SwapView card={w.swap} ctx={ctx({ commitment: w.offers, comparison: w.comparison })} />), renderToStaticMarkup(<PromptList prompts={HOME_PROMPTS} onPick={() => {}} />)].join("");
    const imgs = all.match(/<img[^>]*>/gu) ?? [];
    expect(imgs.length).toBeGreaterThan(5);
    expect(all.match(/<span class="hsk-logo"><img[^>]*><\/span>/gu)).toHaveLength(imgs.length);
    for (const i of imgs) {
      expect(i).toContain('alt=""');
      expect(i).toContain('width="22" height="22"');
      expect(i).toMatch(/src="data:image\/(?:svg\+xml|png);base64,/u);
    }
  });

  it("stands for USDC and WETH on the first screen; the other lines keep their marks and every line its words", () => {
    const html = renderToStaticMarkup(<PromptList prompts={HOME_PROMPTS} onPick={() => {}} />);
    expect(logos(html)).toEqual(["usdc", "weth", "usdc"]);
    expect([...html.matchAll(/data-prompt="([^"]*)"/gu)].map((m) => m[1])).toEqual(["USDC", "WETH", "USDC", "?", "TX"]);
    expect([...html.matchAll(/<span class="landing-token" aria-hidden="true">([^<]*)<\/span>/gu)].map((m) => m[1])).toEqual(["?", "TX"]);
    expect([...html.matchAll(/<span class="landing-text">([^<]*)</gu)].map((m) => m[1])).toEqual(HOME_PROMPTS.map((p) => p.text.replaceAll("'", "&#x27;")));
  });

  it("says the swap is from the source, as it is a new call to it and not the call that was sold", () => {
    const pill = (which: SwapCardValues["which"]) => wrap(<SwapView card={{ ...w.swap, which }} ctx={ctx({ commitment: w.offers, comparison: w.comparison })} />);
    expect(pill("bought")).toContain("From the source you bought");
    expect(pill("best_found")).toContain("From the best other source");
    for (const which of ["bought", "best_found"] as const) expect(pill(which)).not.toMatch(/Route you bought|Best other route found/u);
  });
});
