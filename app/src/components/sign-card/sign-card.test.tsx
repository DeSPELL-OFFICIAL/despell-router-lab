import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { canSign, SignCard, type SignCardProps } from "./sign-card";
import { EMPTY_SWAP, EXAMPLE_SWAP } from "./examples";

const rows = (html: string) => [...html.matchAll(/data-row="([a-z]+)"/g)].map((m) => m[1]);
const signButton = (html: string) => html.match(/<button[^>]*data-action="sign"[^>]*>/)?.[0] ?? "";
const noop = () => {};

const READY: SignCardProps = { ...EXAMPLE_SWAP, sign: { simulation: "passed", onSign: noop } };

describe("SignCard", () => {
  it("keeps the design order: sends, receives, route, cost, check, actions", () => {
    expect(rows(renderToStaticMarkup(<SignCard {...EXAMPLE_SWAP} />))).toEqual(["sends", "receives", "route", "cost", "check", "actions"]);
  });

  it("shows every slot on an empty card, with the sign button disabled", () => {
    const html = renderToStaticMarkup(<SignCard {...EMPTY_SWAP} />);
    expect(rows(html)).toEqual(["sends", "receives", "route", "cost", "check", "actions"]);
    expect(signButton(html)).toContain('disabled=""');
  });

  it("puts contest rows after cost; the decision row stays the card's own", () => {
    const html = renderToStaticMarkup(<SignCard {...READY} extraRows={<div data-row="circuit">Circuit #7 open</div>} />);
    expect(rows(html)).toEqual(["sends", "receives", "route", "cost", "circuit", "check", "actions"]);
  });

  it("cannot be handed a sign button by the page", () => {
    // `action` was the old free-form decision slot. It is gone from the type, and anything passed under that
    // name is ignored, so a page cannot draw an enabled button that skips the gate.
    const props = { ...EMPTY_SWAP, action: <button data-action="sign">Sign anyway</button> } as SignCardProps;
    const html = renderToStaticMarkup(<SignCard {...props} />);
    expect(html).not.toContain("Sign anyway");
    expect(signButton(html)).toContain('disabled=""');
  });

  it("turns the sign button on only when everything holds", () => {
    expect(canSign(READY)).toBe(true);
    expect(signButton(renderToStaticMarkup(<SignCard {...READY} />))).not.toContain("disabled");

    const off: Array<[string, SignCardProps]> = [
      ["no gate", { ...READY, sign: undefined }],
      ["nothing sent", { ...READY, sends: undefined }],
      ["nothing received", { ...READY, receives: undefined }],
      ["simulation pending", { ...READY, sign: { simulation: "pending", onSign: noop } }],
      ["simulation failed", { ...READY, sign: { simulation: "failed", onSign: noop } }],
      ["no simulation", { ...READY, sign: { simulation: "none", onSign: noop } }],
      ["signing in flight", { ...READY, sign: { simulation: "passed", busy: true, onSign: noop } }],
      ["check stop", { ...READY, check: { tone: "stop", title: "Pool held" } }],
      ["check partial", { ...READY, check: { tone: "partial", title: "Some checks did not run" } }],
      ["no check", { ...READY, check: undefined }],
      ["wallet not ready", { ...READY, prerequisite: { label: "Switch to Base Sepolia", onClick: noop } }],
      ["already signed", { ...READY, outcome: { received: { amount: "+0.006", token: "ETH" }, tx: { hash: "0xabc", href: "https://example.org/tx/0xabc" } } }],
    ];
    for (const [why, props] of off) {
      expect(canSign(props), why).toBe(false);
      // Where a sign button is drawn at all, it is disabled.
      const button = signButton(renderToStaticMarkup(<SignCard {...props} />));
      if (button) expect(button, why).toContain('disabled=""');
    }
  });

  it("puts the wallet step in the button's place while the wallet is not ready", () => {
    const html = renderToStaticMarkup(<SignCard {...READY} prerequisite={{ label: "Connect wallet", onClick: noop }} />);
    expect(html).toContain('data-action="prerequisite"');
    expect(html).toContain("Connect wallet");
    expect(html).not.toContain('data-action="sign"');
  });

  it("shows what arrived and the transaction after signing, with no sign button", () => {
    const html = renderToStaticMarkup(
      <SignCard {...READY} outcome={{ received: { amount: "+0.006045", token: "ETH" }, tx: { hash: "0x" + "ab".repeat(32), href: "https://sepolia.basescan.org/tx/0xab" } }} />,
    );
    expect(rows(html)).toEqual(["sends", "receives", "route", "cost", "received", "tx", "check"]);
    expect(html).toContain("+0.006045 ETH");
    expect(html).toContain('href="https://sepolia.basescan.org/tx/0xab"');
    expect(html).not.toContain('data-action="sign"');
  });

  it("uses a plain box, not a disclosure, when the check has no details", () => {
    const empty = renderToStaticMarkup(<SignCard {...EMPTY_SWAP} />);
    expect(empty).not.toContain('<details class="ds-sum');
    expect(empty).toContain('<div class="ds-sum is-plain" data-row="check">');
    expect(renderToStaticMarkup(<SignCard {...EXAMPLE_SWAP} />)).toContain('<details class="ds-sum is-ok" data-row="check">');
  });

  it("treats a null route label as empty", () => {
    const html = renderToStaticMarkup(<SignCard {...EMPTY_SWAP} route={{ label: null }} />);
    expect(html).toMatch(/data-row="route"><span class="ds-flow-k">Route<\/span><span class="ds-flow-v is-empty">/);
  });

  it("renders repeated labels without dropping rows", () => {
    const html = renderToStaticMarkup(
      <SignCard
        {...EXAMPLE_SWAP}
        cost={{ total: "$0.02", items: [{ label: "Gas", value: "$0.01" }, { label: "Gas", value: "$0.01" }] }}
        check={{ tone: "ok", title: "ok", detail: [["Chain", "Base Sepolia"], ["Chain", "GIWA Sepolia"]] }}
      />,
    );
    expect(html.match(/<span>Gas<\/span>/g)).toHaveLength(2);
    expect(html).toContain("Base Sepolia");
    expect(html).toContain("GIWA Sepolia");
  });

  it("shows a contest's line inside the check box, closed or open, without making it a details toggle", () => {
    const line = <span data-line="circuit">Pool judgment circuit #7 · same judgment</span>;
    const plain = renderToStaticMarkup(<SignCard {...EMPTY_SWAP} check={{ tone: "plain", title: "Connect a wallet", line }} />);
    expect(plain).toMatch(/<div class="ds-sum is-plain" data-row="check"><div class="ds-sum-head">.*<span class="ds-sum-line" data-row="check-line"><span data-line="circuit">Pool judgment circuit #7 · same judgment<\/span><\/span>/u);
    const open = renderToStaticMarkup(<SignCard {...READY} check={{ ...READY.check!, line }} />);
    // In the <summary>, so it shows while the box is closed.
    expect(open).toMatch(/<summary class="ds-sum-head">.*data-row="check-line".*<\/summary>/u);
  });
});

/*
  Other pages draw this card too. The sums are of the markup before a card could be given marks (main b387779d): a card
  given none is still the same to the letter.
*/
describe("a card given no marks", () => {
  const FULL: SignCardProps = {
    ...EXAMPLE_SWAP,
    sends: { amount: "-100", token: "USDC", chain: "Base", note: "n" },
    outcome: { received: { amount: "+0.0418", token: "WETH", chain: "Base" }, tx: { hash: "0x1234567890abcdef1234567890abcdef", href: "https://basescan.org/tx/0x1" } },
  };
  const sum = (props: SignCardProps) => createHash("sha256").update(renderToStaticMarkup(<SignCard {...props} />)).digest("hex");

  it("is drawn as before, to the letter", () => {
    expect(sum(EXAMPLE_SWAP)).toBe("05b97671b236a2cfd85ea7ef70c400ea716b226090dd3c30fe9b0ac03be1af51");
    expect(sum(EMPTY_SWAP)).toBe("9145f3cf81f24899bcf7397ab47e641e78c08fddc2ca2261cdb5530ebc475540");
    expect(sum(FULL)).toBe("12a4c0365c2f28c18ca3b2fd51d33650bf40afb8ee452a06ef84ebc63ce6fa8f");
  });

  it("draws a given mark in the letters' place and before the route", () => {
    const html = renderToStaticMarkup(
      <SignCard {...FULL} sends={{ ...FULL.sends!, mark: <i>T</i>, note: <i>N</i> }} route={{ ...FULL.route!, mark: <i>R</i> }} outcome={{ ...FULL.outcome!, received: { ...FULL.outcome!.received, mark: <i>W</i> } }} />,
    );
    expect(html).toContain('<i>T</i><span>-100 USDC</span><span class="via">Base</span></span><span class="ds-flow-u"><i>N</i></span>');
    expect(html).toContain("<i>R</i><span>Uniswap v4 · test pool</span>");
    expect(html).toContain('<i>W</i><span>+0.0418 WETH</span><span class="via">Base</span>');
    expect(html).not.toContain(">USD</span>");
  });
});
