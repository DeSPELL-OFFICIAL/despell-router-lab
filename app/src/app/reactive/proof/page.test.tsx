import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TookLine } from "@/components/reactive/bits";
import { HistoryView } from "@/components/reactive/history-view";
import { platformLatency } from "@/lib/reactive/latency-record";
import { PlatformMeasured } from "./platform-measured";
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

describe("the time from change to mark, on a panel", () => {
  it("says Simulated beside the seconds on a rehearsal build only", () => {
    const took = { seconds: 1.2, blocks: 1, precision: "ms" as const };
    expect(renderToStaticMarkup(<TookLine took={took} simulated={false} />)).not.toContain("Simulated");
    const fork = renderToStaticMarkup(<TookLine took={took} simulated />);
    expect(fork).toContain("1.2 s");
    expect(fork).toContain(">Simulated<");
    // The site's own build has no rehearsal line, so nothing is marked simulated there.
    expect(renderToStaticMarkup(<TookLine took={took} />)).not.toContain("Simulated");
  });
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

  it("puts Simulated beside every time from change to mark on a rehearsal build, and nowhere on the site", () => {
    const marked = history({ fees: true, marks: true, tests: true, reactions: true });
    const c = marked.changes[0];
    const took = { seconds: 2, blocks: 2, precision: "s" as const };
    marked.changes = [{ ...c, mark: { ...where(202, 3), poolId: POOL, kind: "marked", newStatus: 2 } as never, took }];
    const site = renderToStaticMarkup(<HistoryView answer={{ ok: true, history: marked, readAt: 0, source: "the log index" }} rehearsal={null} />);
    expect(site).not.toContain("Simulated");
    expect(site).toContain("2 s");
    const fork = renderToStaticMarkup(<HistoryView answer={{ ok: true, history: marked, readAt: 0, source: "the log index" }} rehearsal="Marks are written by a stand-in." />);
    // The line on top, the median and the row.
    expect(fork.match(/>Simulated</gu)).toHaveLength(3);
  });
});

describe("the platform's measured record on /reactive/proof", () => {
  it("shows every change of the deployment's record with its three transactions, and no Simulated", () => {
    const out = renderToStaticMarkup(<PlatformMeasured />);
    const n = platformLatency.runs.length;
    expect(out).toContain("This platform, at its deployment");
    expect(out.match(/<tr>/gu)).toHaveLength(n + 1);
    for (const r of platformLatency.runs) {
      expect(out).toContain(`https://sepolia.basescan.org/tx/${r.feeTx}`);
      expect(out).toContain(`https://lasna.reactscan.net/tx/${r.reactionTx}`);
      expect(out).toContain(`https://sepolia.basescan.org/tx/${r.markTx}`);
    }
    expect(out).toContain(`${platformLatency.summary.medianSeconds} s`);
    expect(out).toContain("opened at 0.05%");
    expect(out).not.toContain("Simulated");
  });

  it("says how many changes were not marked when some were", () => {
    const out = renderToStaticMarkup(<PlatformMeasured record={{ ...platformLatency, summary: { ...platformLatency.summary, reported: 14, missing: 1 } }} />);
    expect(out).toContain("1 not marked");
    expect(out).not.toContain("none missing");
  });
});

