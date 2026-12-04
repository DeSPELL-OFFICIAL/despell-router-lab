import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { board, PLATFORM, pool } from "@/lib/reactive/fixture";
import type { Live } from "./live";

// The card's own reads and runs are stubbed: this is only where the amount is typed.
const live: Live = {
  platform: PLATFORM,
  amountIn: 25_000_000n,
  setAmountIn: () => {},
  board: board([pool(0)], { amountIn: 25_000_000n }),
  boardFailing: false,
  ownPositions: null,
  ownFailing: false,
  freshBoard: async () => board([pool(0)]),
  params: null,
  watch: null,
  watchFailing: false,
  account: null,
  rightNetwork: false,
  wallet: null,
  now: 0,
  walletStep: () => ({ label: "Connect wallet", onClick: () => {} }),
};
vi.mock("./live", () => ({ useLive: () => live }));
vi.mock("./use-prepared", () => ({ usePrepared: () => ({ prepared: null, stale: false, preparedAt: 0, error: null }) }));
// Whether the card is busy: the test below flips it to see the amount locked while the wallet is open.
const run = { busy: false };
vi.mock("./use-run", () => ({
  useRun: () => ({ phase: { kind: "idle" }, frozen: null, note: null, ran: null, rechecking: false, busy: run.busy, sign: async () => {}, sendAnyway: async () => {}, recheck: async () => {}, reset: () => {}, shownPhase: () => ({ kind: "idle" }) }),
}));

const { SwapPanel } = await import("./swap-panel");
const rows = (html: string) => [...html.matchAll(/data-row="([a-z-]+)"/g)].map((m) => m[1]);
const inputs = (html: string) => html.match(/<input[^>]*aria-label="USDC to swap"[^>]*>/g) ?? [];

describe("where the swap card's amount is typed", () => {
  it("is the line above the card on the button page, as before", () => {
    const html = renderToStaticMarkup(<SwapPanel />);
    expect(html).toMatch(/<label[^>]*>Swap<input[^>]*aria-label="USDC to swap"[^>]*\/?>USDC for ETH<\/label>/u);
    expect(rows(html)).not.toContain("amount");
    expect(inputs(html)).toHaveLength(1);
  });

  it("is a row inside the card when the chat opens it, at the amount the chat named", () => {
    const html = renderToStaticMarkup(<SwapPanel amountInCard />);
    expect(html).not.toContain("USDC for ETH");
    expect(rows(html)).toContain("amount");
    expect(inputs(html)).toHaveLength(1);
    expect(inputs(html)[0]).toContain('value="25"');
    // The row sits inside the card, before the check and the sign row.
    const r = rows(html);
    expect(r.indexOf("amount")).toBeGreaterThan(r.indexOf("cost"));
    expect(r.indexOf("amount")).toBeLessThan(r.indexOf("check"));
  });

  it("takes the amount while the card waits, and locks it while the card is busy", () => {
    const open = inputs(renderToStaticMarkup(<SwapPanel amountInCard />))[0];
    expect(open).not.toMatch(/disabled/u);
    expect(open).toContain('aria-invalid="false"');
    run.busy = true;
    try {
      expect(inputs(renderToStaticMarkup(<SwapPanel amountInCard />))[0]).toMatch(/disabled=""/u);
    } finally {
      run.busy = false;
    }
  });
});
