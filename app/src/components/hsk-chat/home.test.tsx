import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatLanding } from "@/components/landing/chat-landing";
import { brandFor } from "@/components/shell/brand";
import { WalletProviders } from "@/components/wallet/providers";
import { modelView, SYSTEM } from "@/lib/hsk-chat/chat-server";
import { refundChoice } from "@/lib/hsk-chat/flow";
import type { ComparisonCard, ToolAnswer } from "@/lib/hsk-chat/types";
import { comparisonPill } from "./cards";
import { SLOW_LINE } from "@/lib/hsk-chat/answer";
import type { HskUIMessage } from "@/lib/hsk-chat/messages";
import { canSendAgain, HskChat, HOME_PROMPTS, proofParts, REFUND_PROMPTS, RefundChoice } from "./hsk-chat";

/*
  The first screen: one line, one input, five things a person would type. What the page can do shows up as the answer
  to a plain request; nobody picks the outcome. And the words around it say only what happened.
*/

const page = (modelLabel: string | null) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <WalletProviders>
        <HskChat modelLabel={modelLabel} toolsLabel={null} />
      </WalletProviders>
    </QueryClientProvider>,
  );

describe("/hsk first screen", () => {
  it("is one line, one input and five prompts, with nothing to pick an outcome from", () => {
    const html = page("Model: test");
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html.match(/data-prompt=/g)).toHaveLength(5);
    expect(html).toContain('id="hsk-input"');
    expect(html).not.toMatch(/Honest router|Slightly bad router|Bad router/);
    expect(html).not.toContain("hsk-rail");
  });

  it("does not say in a prompt whether a seller is honest", () => {
    expect(HOME_PROMPTS).toHaveLength(5);
    for (const p of HOME_PROMPTS) expect(p.text).not.toMatch(/honest|bad|dishonest|cheat/i);
  });

  it("stays closed without a model: the input and the prompts are off", () => {
    const html = page(null);
    expect(html).toContain("LLM not configured");
    expect(html.match(/<button[^>]*data-prompt=[^>]*disabled/g)).toHaveLength(5);
  });

  it("is a component any page can use with its own words", () => {
    const html = renderToStaticMarkup(
      <ChatLanding hero="Hello" prompts={[{ text: "One", mark: "A" }]} onPick={() => {}}>
        <form data-composer />
      </ChatLanding>,
    );
    expect(html.indexOf("Hello")).toBeLessThan(html.indexOf("data-composer"));
    expect(html.indexOf("data-composer")).toBeLessThan(html.indexOf("One"));
  });

  it("offers the two ways on after a refund as lines like the first screen's, and only the swap when nobody is left", () => {
    const both = renderToStaticMarkup(<RefundChoice moreSellers disabled={false} onPick={() => {}} />);
    expect([...both.matchAll(/landing-text">([^<]+)</g)].map((m) => m[1])).toEqual(REFUND_PROMPTS.map((p) => p.text));
    expect(REFUND_PROMPTS.map((p) => p.text)).toEqual(["Swap on the best route you found", "Try another seller"]);
    // What a press sends is what the server reads as the choice.
    expect(REFUND_PROMPTS.map((p) => refundChoice(p.text))).toEqual(["swap", "next"]);
    const last = renderToStaticMarkup(<RefundChoice moreSellers={false} disabled={false} onPick={() => {}} />);
    expect(last).toContain("Swap on the best route you found");
    expect(last).not.toContain("Try another seller");
    expect(SYSTEM).toMatch(/never choose for them/);
  });

  it("offers the same words again when the model was too slow, and only then", () => {
    const msg = (role: "user" | "assistant", text: string) => ({ id: role + text, role, parts: [{ type: "text" as const, text }] });
    const slow = [msg("user", "Swap 4 USDC to WETH on Base"), msg("assistant", `One whole sentence. ${SLOW_LINE}`)] as HskUIMessage[];
    expect(canSendAgain(slow)).toBe("Swap 4 USDC to WETH on Base");
    expect(canSendAgain(slow.slice(0, 1))).toBeNull();
    expect(canSendAgain([])).toBeNull();
    expect(canSendAgain([slow[0], msg("assistant", "The payment card is open.")] as HskUIMessage[])).toBeNull();
    expect(canSendAgain([...slow, msg("user", "hello")] as HskUIMessage[])).toBeNull();
    // Once a tool ran there is something on screen that sending again would drop.
    expect(canSendAgain([slow[0], { ...slow[1], parts: [{ type: "tool-seller_offers", toolCallId: "t", state: "output-available", input: {}, output: { ok: true } }, ...slow[1].parts] }] as unknown as HskUIMessage[])).toBeNull();
  });

  it("drops Router Lab from the header on /hsk only", () => {
    expect(brandFor("/hsk")).toBeNull();
    expect(brandFor("/hsk/proof")).toBeNull();
    for (const p of ["/", "/reactive", "/hskx", null]) expect(brandFor(p)).toBe("Router Lab");
  });

  it("links only the proof page's own path in the model's words", () => {
    expect(proofParts("See /hsk/proof.")).toEqual(["See ", { proof: true }, "."]);
    expect(proofParts("See https://evil.example/hsk/proof or /hsk/proofs")).toEqual(["See https://evil.example/hsk/proof or /hsk/proofs"]);
  });
});

describe("words say only what happened", () => {
  const comparison = (sold: Partial<ComparisonCard["sold"]>) =>
    ({ ok: true, card: { kind: "same_block_comparison", promise: { kept: true, shortBps: 0, noiseBand: false }, sold: { verdict: "best", rawVerdict: "best", diffBps: 0, noiseBand: false, ...sold }, badges: [] } }) as unknown as ToolAnswer;

  it("tells the model if the promise is signed, and if the sold route gave the most", () => {
    const promise = { ok: true, card: { kind: "seller_offers", router: { status: "simulated" }, badges: [] } } as unknown as ToolAnswer;
    expect(modelView(promise)).toMatchObject({ promiseSignature: "simulated" });
    expect(modelView(comparison({}))).toMatchObject({ soldGaveTheMost: true });
    expect(modelView(comparison({ diffBps: -2, freshAllowance: true }))).toMatchObject({ soldRoute: "best", soldGaveTheMost: false });
    expect(SYSTEM).toContain("soldGaveTheMost");
    expect(SYSTEM).toContain("promiseSignature");
    expect(SYSTEM).not.toMatch(/signed best-execution promise|is recorded on HashKey Chain/);
  });

  it("tells the model a simulated or undeployed settlement settled nothing", () => {
    const settle = (status: string, record: string) =>
      modelView({ ok: true, card: { kind: "settle_and_record", settle: { status }, record: { status: record }, badges: [] } } as unknown as ToolAnswer);
    for (const s of ["simulated", "not_deployed"]) expect(settle(s, "not_deployed")).toMatchObject({ feeSettled: false, recorded: false, note: expect.stringMatching(/nothing (was )?settled/) });
    // What the person sent from the card since never comes here: neither that it was nor that it was not.
    for (const [s, r] of [["ready", "waiting_settlement"], ["ready", "ready"], ["unknown", "waiting_settlement"]] as const) {
      const view = settle(s, r);
      expect(view).toMatchObject({ feeSettled: "not known here", recorded: "not known here", note: "the person sends from the card what is ready: the card shows whether it was sent, that is not known here" });
    }
    expect(settle("simulated", "ready")).toMatchObject({ feeSettled: false, recorded: "not known here", note: expect.stringMatching(/^nothing was settled: the payment is simulated.*card shows whether it was sent/) });
    expect(SYSTEM).toMatch(/feeSettled or recorded is not true/);
    expect(SYSTEM).toContain("feeSettled");
  });

  it("calls a route Best only when it gave the most; passed by the allowance it says so", () => {
    const c = (s: Partial<ComparisonCard["sold"]>) => (comparison(s) as unknown as { card: ComparisonCard }).card;
    expect(comparisonPill(c({}))).toBe("Best");
    expect(comparisonPill(c({ diffBps: -2 }))).toBe("Within allowance");
    expect(comparisonPill(c({ verdict: "worse", diffBps: -145 }))).toBe("Worse");
  });
});
