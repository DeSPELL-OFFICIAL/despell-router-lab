import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HskUIMessage } from "@/lib/hsk-chat/messages";
import type { CardContext } from "./cards";

/*
  The paid amount's way through the page: from the payment card's report into
  the message, and from the message to the cards of that promise only.
*/

const page = vi.hoisted(() => ({ messages: [] as unknown[], send: vi.fn(), effects: [] as Array<() => unknown>, seen: [] as Array<{ kind: string; id: string; ctx: CardContext }> }));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), useEffect: (f: () => unknown) => void page.effects.push(f) }));
vi.mock("@ai-sdk/react", () => ({ useChat: () => ({ messages: page.messages, setMessages: () => {}, status: "ready", error: undefined, stop: () => {}, regenerate: () => {}, sendMessage: page.send }) }));
vi.mock("wagmi", () => ({ useConnection: () => ({ address: undefined }) }));
vi.mock("@/components/wallet/providers", () => ({ useWalletPicker: () => ({ setOpen: () => {} }) }));
vi.mock("./cards", () => {
  const view = ({ card, ctx }: { card: { kind: string; id: string }; ctx?: CardContext }) => {
    if (ctx) page.seen.push({ kind: card.kind, id: card.id, ctx });
    return null;
  };
  return { ComparisonView: view, OffersView: view, PaymentView: view, SettleView: view, SwapView: view, UncomparedView: view, VerdictView: view, explorerTx: () => null };
});
const { HskChat } = await import("./hsk-chat");

const tool = (name: string, kind: string, id: string) => ({ type: `tool-${name}`, toolCallId: `${name}-${id}`, state: "output-available", input: {}, output: { ok: true, commitmentId: id, card: { kind, id, commitmentId: id, flowId: `f_${id}`, offers: [] } } });
const answer = (id: string, ...parts: unknown[]) => ({ id, role: "assistant", parts });
const paid = (commitmentId: string, amountRaw?: string) => ({ id: `u_${commitmentId}`, role: "user", parts: [{ type: "text", text: "I paid the route fee on the payment card." }], metadata: { hsk: { step: "payment", commitmentId, flowId: `f_${commitmentId}`, state: { p: "t" }, ...(amountRaw ? { amountRaw } : {}) } } });
const sale = (id: string) => answer(`a_${id}`, tool("seller_offers", "seller_offers", id), tool("hsp_pay", "hsp_payment", id));
const verdict = (id: string) => answer(`v_${id}`, tool("verdict", "verdict", id));

function draw(messages: unknown[]) {
  page.messages = messages as HskUIMessage[];
  page.seen.length = 0;
  page.effects.length = 0;
  renderToStaticMarkup(<HskChat modelLabel="m" toolsLabel={null} />);
  return (kind: string, id: string) => page.seen.find((s) => s.kind === kind && s.id === id)!.ctx;
}
/** The page's own effects, run once as after drawing; those that need a window do nothing here. */
const settle = () => {
  for (const f of page.effects) {
    try {
      f();
    } catch {
      // needs a document
    }
  }
};

beforeEach(() => void page.send.mockReset());

describe("the paid amount through the page", () => {
  it("reaches the payment and the verdict card of its own promise only", () => {
    const ctx = draw([sale("a"), paid("a", "100021"), verdict("a"), sale("b"), paid("b", "99990"), verdict("b"), sale("c"), paid("c"), verdict("c")]);
    for (const kind of ["hsp_payment", "verdict"]) {
      expect(ctx(kind, "a").paidRaw, kind).toBe("100021");
      expect(ctx(kind, "b").paidRaw, kind).toBe("99990");
      expect(ctx(kind, "c").paidRaw, kind).toBeUndefined();
    }
  });

  it("is sent with the card's report as it came, and left out where there is none", () => {
    for (const amountRaw of ["100021", undefined]) {
      page.send.mockReset();
      const ctx = draw([sale("a")]);
      ctx("hsp_payment", "a").report({ flowId: "f_a", state: { p: "t" }, ...(amountRaw ? { amountRaw } : {}) });
      settle();
      expect(page.send).toHaveBeenCalledTimes(1);
      const hsk = page.send.mock.calls[0][0].metadata.hsk;
      expect(hsk).toMatchObject({ step: "payment", commitmentId: "a", flowId: "f_a" });
      expect(hsk.amountRaw).toBe(amountRaw);
    }
  });
});
