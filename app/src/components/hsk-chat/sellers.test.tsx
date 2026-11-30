import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { modelView, SYSTEM } from "@/lib/hsk-chat/chat-server";
import { checkOffers } from "@/lib/hsk-chat/checks";
import { runStubTool } from "@/lib/hsk-chat/stub-tools";
import type { Hex, OffersCard, ToolAnswer } from "@/lib/hsk-chat/types";
import { OffersView } from "./cards";

/*
  The sellers' offers before paying: three claims side by side, a pick the card
  counts again from the block hash, and nothing that says what is sold.
*/

const hash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;
async function offers(n: bigint): Promise<OffersCard> {
  const a = await runStubTool("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 }, undefined, { blockHash: hash(n) });
  if (!a.ok) throw new Error(a.message);
  return a.card as OffersCard;
}
const text = (c: OffersCard, signed?: ReadonlySet<string>) => renderToStaticMarkup(<OffersView card={c} signed={signed} />);
const past = { sellerId: "alder", name: "Alder", commitmentId: "c_old", blockNumber: "1", promised: { raw: "2", formatted: "2", token: "WETH" }, measured: null, shortBps: null, promiseKept: false, refundReason: "promise_broken" as const };

describe("sellers' offers", () => {
  it("picks by the block hash, in order of seller id, and the card counts it again", async () => {
    for (const [n, id] of [[0n, "alder"], [1n, "birch"], [2n, "cedar"], [3n, "alder"], [2n ** 255n + 1n, undefined]] as const) {
      const c = await offers(n);
      expect(checkOffers(c, Date.now())).toEqual({ ok: true, problems: [] });
      if (id) expect(c.choice.sellerId).toBe(id);
    }
    const c = await offers(1n);
    const other = c.offers.map((o) => (o.sellerId === "cedar" ? { ...o, status: "chosen" as const } : o.status === "chosen" ? { ...o, status: "open" as const } : o));
    const cedar = c.offers.find((o) => o.sellerId === "cedar")!;
    for (const bad of [
      // Another seller put in as the pick, with or without the choice saying so.
      { ...c, offers: other, promiseHash: cedar.promiseHash! },
      { ...c, offers: other, promiseHash: cedar.promiseHash!, choice: { ...c.choice, sellerId: "cedar", index: 2 } },
      { ...c, choice: { ...c.choice, blockHash: hash(2n) } },
      { ...c, choice: { ...c.choice, blockHash: "0x1" as Hex } },
      { ...c, choice: { ...c.choice, of: 2 } },
      { ...c, choice: { ...c.choice, rule: "only_one_left" as const } },
      { ...c, choice: { ...c.choice, sellerId: "alder" } },
      // The name drawn is another seller's, or an offer's name is not its own seller's.
      { ...c, choice: { ...c.choice, name: "Cedar" } },
      { ...c, choice: { ...c.choice, name: "Cedar" }, offers: c.offers.map((o) => (o.sellerId === "birch" ? { ...o, name: "Cedar" } : o)) },
      // A hash or a tolerance that is not the chosen offer's.
      { ...c, promiseHash: cedar.promiseHash! },
      { ...c, toleranceBps: 500 },
      { ...c, offers: c.offers.map((o) => ({ ...o, status: "chosen" as const })) },
      { ...c, offers: c.offers.map((o) => ({ ...o, status: "open" as const })) },
      { ...c, offers: [...c.offers, c.offers[0]] },
      { ...c, past: [{ ...past, sellerId: "birch" }] },
      { ...c, expiresAt: 1 },
      { ...c, buy: { ...c.buy, address: c.sell.address } },
    ] as OffersCard[]) {
      expect(checkOffers(bad, Date.now()).ok).toBe(false);
    }
  });

  it("leaves out of the count a seller with no offer, and one refunded before", async () => {
    const c = await offers(1n);
    const two = c.offers.map((o) => (o.sellerId === "alder" ? { ...o, status: "no_offer" as const, promiseHash: null, toleranceBps: null } : o));
    // Left: birch, cedar. 1 mod 2 = 1 would be cedar, so birch no longer follows.
    expect(checkOffers({ ...c, offers: two, choice: { ...c.choice, of: 2, index: 1 } }, Date.now()).ok).toBe(false);
    const even = await offers(4n); // 4 mod 3 = 1: birch, and 4 mod 2 = 0: birch again without alder
    const without = { ...even, choice: { ...even.choice, of: 2, index: 0 } };
    expect(checkOffers({ ...without, offers: even.offers.map((o) => (o.sellerId === "alder" ? { ...o, status: "no_offer" as const, promiseHash: null, toleranceBps: null } : o)) }, Date.now()).ok).toBe(true);
    expect(checkOffers({ ...without, past: [past], offers: even.offers.map((o) => (o.sellerId === "alder" ? { ...o, status: "refunded" as const } : o)) }, Date.now()).ok).toBe(true);
  });

  it("shows the three claims, the pick with its reason, and who runs the sellers", async () => {
    const c = await offers(1n);
    const html = text(c);
    for (const name of ["Alder", "Birch", "Cedar"]) expect(html).toContain(name);
    expect(html.match(/within 10 bps of the best/g)).toHaveLength(3);
    expect(html).toContain("picked");
    expect(html).toContain(c.choice.reason);
    expect(html).toContain("in order of seller id");
    expect(html).toContain("Demo sellers run by DeSpell");
    expect(html).toContain("demo sellers run by DeSpell");
    expect(html).toContain("simulated");
  });

  it("says nothing before paying about what is sold: no route, no source, no amount out", async () => {
    const c = await offers(1n);
    expect(JSON.stringify(c)).not.toMatch(/LI\.FI|KyberSwap|OpenOcean|Uniswap|promisedOut|routeHash/);
    expect(text(c)).not.toMatch(/LI\.FI|KyberSwap|OpenOcean|Uniswap/);
    const view = JSON.stringify(modelView({ ok: true, card: c } as unknown as ToolAnswer));
    expect(view).not.toContain(c.promiseHash);
    expect(modelView({ ok: true, card: c } as unknown as ToolAnswer)).toMatchObject({ picked: "Birch", pickedBy: "block_hash" });
    expect(SYSTEM).not.toMatch(/Alder|Birch|Cedar|LI\.FI|OpenOcean|Uniswap/);
    expect(SYSTEM).toContain("run by DeSpell");
  });

  it("calls a seller refunded only once the person signed that refund", async () => {
    const even = await offers(4n);
    const c: OffersCard = { ...even, past: [past], offers: even.offers.map((o) => (o.sellerId === "alder" ? { ...o, status: "refunded" as const } : o)), choice: { ...even.choice, of: 2, index: 0 } };
    expect(text(c)).toContain("refund: waiting for your signature");
    const signed = text(c, new Set(["c_old"]));
    expect(signed).not.toContain("waiting for your signature");
    // Signed is all it is: the payment is simulated and no fee moved.
    expect(signed).toContain(">refund signed<");
    expect(signed).not.toMatch(/>refunded</);
    expect(signed).toContain("the promise was broken");
    // A renewed round leaves the refunded seller out of the offers; it is still on the card.
    const renewed = { ...c, renewed: true, offers: c.offers.filter((o) => o.sellerId !== "alder") };
    expect(text(renewed)).toContain("Alder");
    expect(text(renewed)).toContain("asked again at a new block");
  });
});
