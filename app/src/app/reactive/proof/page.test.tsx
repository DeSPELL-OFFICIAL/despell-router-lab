import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryView } from "@/components/reactive/history-view";
import type { History } from "@/lib/reactive/history";

const fetchSpy = vi.fn(async () => {
  throw new Error("offline");
});
beforeEach(() => vi.stubGlobal("fetch", fetchSpy));
afterEach(() => vi.unstubAllGlobals());

const POOL = `0x${"aa".repeat(32)}` as const;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const where = (block: number, tx: number) => ({ tx: H(tx), block: BigInt(block), logIndex: 0, at: 1_000 + block, atMs: null });

const history = (read: History["read"]): History => ({
  changes: [{ poolId: POOL, change: { ...where(200, 2), poolId: POOL, change: 2, oldFee: 500, newFee: 100_000 }, detect: null, mark: null, took: null }],
  reopens: [],
  flags: [],
  head: { base: 300n, lasna: null },
  gaps: read.marks ? [] : ["marks on Base Sepolia (HTTP 429)"],
  read,
});

describe("/reactive/proof", () => {
  it("is open, with its own title, and renders when nothing outside answers", async () => {
    const page = await import("./page");
    expect(page.metadata.title).toBe("Proof · On-chain reflex · Reactive Omni");
    expect(page.revalidate).toBe(30);
    await expect(page.default()).resolves.toBeTruthy();
  }, 60_000);

  it("says the history could not be read, and never shows it empty", () => {
    const out = renderToStaticMarkup(<HistoryView answer={{ ok: false, why: "no log source answered", readAt: 0 }} rehearsal={null} />);
    expect(out).toContain("Could not read the history");
    expect(out).toContain("no log source answered");
    expect(out).not.toContain("No fee change yet");
  });

  it("marks a list it could not read as not read, not as missing", () => {
    const out = renderToStaticMarkup(<HistoryView answer={{ ok: true, history: history({ fees: true, marks: false, tests: true, reactions: false }), readAt: 0, source: "the log index" }} rehearsal={null} />);
    expect(out).toContain("marks not read");
    expect(out).toContain("Not read: marks on Base Sepolia (HTTP 429)");
    expect(out).toContain("PoolGuard&#x27;s logs could not be read");
    expect(out).not.toContain("no mark yet");
  });

  it("says no mark yet only when the marks were read", () => {
    const out = renderToStaticMarkup(<HistoryView answer={{ ok: true, history: history({ fees: true, marks: true, tests: true, reactions: true }), readAt: 0, source: "the log index" }} rehearsal="Marks are written by a stand-in." />);
    expect(out).toContain("no mark yet");
    expect(out).toContain("no reaction found");
    expect(out).toContain("fee 0.05% → 10%");
    expect(out).toContain("Simulated");
  });
});
