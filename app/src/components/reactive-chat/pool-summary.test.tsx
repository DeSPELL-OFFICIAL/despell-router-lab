import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { board, fresh, narrowed, OWNER, pool } from "@/lib/reactive/fixture";
import { PoolSummary } from "./pool-summary";

const rows = (html: string) => [...html.matchAll(/data-pool="([^"]+)" data-tone="([a-z]+)"/g)].map((m) => [m[1], m[2]]);

describe("the chat's first-screen pool card", () => {
  it("lists every pool the board read, in order, each with its mark as a badge", () => {
    const b = board([narrowed(1, 30), pool(0), fresh(2), pool(3, { mark: { status: 3, markedAt: 1_795_699_990 } })]);
    const html = renderToStaticMarkup(<PoolSummary board={b} account={null} failing={false} simulated={false} />);
    expect(rows(html)).toEqual([["Pool A", "open"], ["Pool B", "narrowed"], ["Pool C", "narrowed"], ["Pool D", "blocked"]]);
    for (const label of ["Open", "Narrowed", "Blocked"]) expect(html).toContain(`>${label}</span>`);
    expect(html).toContain("fee 0.05%");
    expect(html).toContain("Read at block 10");
    expect(html).not.toContain("yours");
    expect(html).not.toContain("Simulated");
  });

  it("names the visitor's own pools, the pools left unread, and a simulated chain", () => {
    const b = board([pool(0), pool(9)], { total: 12 });
    const html = renderToStaticMarkup(<PoolSummary board={b} account={OWNER} failing={false} simulated />);
    expect(html.match(/ · yours/g)?.length).toBe(2);
    expect(html).toContain("2 of 12 pools shown");
    expect(html).toContain("Simulated");
  });

  it("says when nothing is read yet, the read failed, or there are no pools", () => {
    expect(renderToStaticMarkup(<PoolSummary board={null} account={null} failing={false} simulated={false} />)).toContain("Reading the pools…");
    expect(renderToStaticMarkup(<PoolSummary board={null} account={null} failing simulated={false} />)).toContain("Could not read the pools.");
    expect(renderToStaticMarkup(<PoolSummary board={board([])} account={null} failing={false} simulated={false} />)).toContain("No pools yet.");
  });
});
