import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BuyButton } from "./buy-button";

const TOKEN = "0x0000000000000000000000000000000000000001";

describe("BuyButton", () => {
  it("opens the buy card on a chain the card signs on, with the DeSpell link as a second choice", () => {
    const html = renderToStaticMarkup(<BuyButton chainId={8453} tokenAddress={TOKEN} symbol="NVDAc" primary />);
    expect(html).toContain('<button type="button" class="ds-btn is-primary">Buy NVDAc</button>');
    expect(html).toContain(">Open in DeSpell</button>");
  });

  it("keeps the DeSpell link on a chain the card does not sign on", () => {
    const html = renderToStaticMarkup(<BuyButton chainId={137} tokenAddress={TOKEN} symbol="NVDAx" primary />);
    expect(html).toMatch(/<button type="button" class="ds-btn is-secondary" disabled="" aria-describedby="[^"]+">Buy NVDAx<\/button>/u);
    expect(html).toContain("Buying on this page is not wired for this chain yet.");
    expect(html).toContain(">Open in DeSpell</button>");
  });

  it("says why the DeSpell link is off there, when it is", () => {
    const html = renderToStaticMarkup(<BuyButton chainId={137} tokenAddress={TOKEN} symbol="NVDAx" primary={false} disabledReason="DeSpell cannot buy this token." />);
    expect(html).toContain("DeSpell link: DeSpell cannot buy this token.");
    expect(html).not.toContain(">Open in DeSpell</button>");
  });
});
