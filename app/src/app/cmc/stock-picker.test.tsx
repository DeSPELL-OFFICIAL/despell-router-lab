import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PickableStock } from "@despell-lab/cmc";
import { StockPicker } from "./stock-picker";

const stock = (symbol: string, rwaId: number, evmWrappers = 5): PickableStock => ({
  rwaId,
  symbol,
  name: `${symbol} Inc`,
  tokenizedMarketCapUsd: 1_000_000 * rwaId,
  evmWrappers,
  issuers: 3,
});

const STOCKS = ["NVDA", "SPCX", "CRCL", "GOOGL", "MSTR", "MU", "TSLA", "INTC", "SNDK", "BRK.B"].map((s, i) => stock(s, i + 1));
const render = (current: string | null) => renderToStaticMarkup(<StockPicker stocks={STOCKS} current={current} />).replace(/<!-- -->/g, "");

describe("StockPicker", () => {
  it("links the first eight stocks as chips and marks the picked one", () => {
    const html = render("tsla");
    const chips = [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);
    expect(chips).toHaveLength(8);
    expect(chips[0]).toEqual(["/cmc?symbol=NVDA", "NVDA"]);
    expect(html).toMatch(/<a [^>]*class="cmc-chip is-on"[^>]*aria-current="page"[^>]*>TSLA<\/a>/);
    expect(html.match(/is-on/g)).toHaveLength(1);
  });

  it("lists every stock in a GET form, with the picked one selected", () => {
    const html = render("TSLA");
    expect(html).toMatch(/<form [^>]*action="\/cmc" method="get"/);
    expect(html.match(/<option value="[^"]+"/g)).toHaveLength(10);
    expect(html).toMatch(/<option value="TSLA" selected="">TSLA · TSLA Inc · 5 wrappers · \$7M tokenized<\/option>/);
    expect(html).not.toContain("Pick a stock</option>");
  });

  it("escapes symbols in links", () => {
    expect(render(null)).not.toContain("BRK.B</a>"); // ninth and tenth are menu only
    const html = renderToStaticMarkup(<StockPicker stocks={[stock("A&B", 1)]} current={null} />);
    expect(html).toContain('href="/cmc?symbol=A%26B"');
  });

  it("with no stock picked, the menu asks for one", () => {
    expect(render(null)).toContain('<option value="" disabled="" selected="">Pick a stock</option>');
  });
});
