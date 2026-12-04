import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { PLATFORM } from "./deployment";
import { platformLatency, readLatency } from "./latency-record";

const deployment = JSON.parse(readFileSync(new URL("../../../../reactive/deployments/platform-base-sepolia.json", import.meta.url), "utf8")) as { commit: string; visit: { poolId: string } };
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const HASH = /^0x[0-9a-f]{64}$/u;

describe("the platform's latency record", () => {
  it("is of the deployed contracts and the first visit's pool", () => {
    const p = PLATFORM!;
    expect([platformLatency.hook, platformLatency.guard, platformLatency.reflex]).toEqual([p.hook, p.guard, p.reflex]);
    expect(platformLatency.poolId).toBe(deployment.visit.poolId);
    expect(platformLatency.commit).toBe(deployment.commit);
  });

  it("has a summary its own runs give", () => {
    const { runs, summary: s } = platformLatency;
    const seconds = runs.map((r) => r.seconds);
    expect(runs.map((r) => r.change)).toEqual(runs.map((_, i) => i + 1));
    expect(s.changes).toBe(runs.length);
    expect(s.reported).toBe(runs.filter((r) => HASH.test(r.markTx)).length);
    expect(s.missing).toBe(s.changes - s.reported);
    expect(s.medianSeconds).toBe(median(seconds));
    expect(s.medianBlocks).toBe(median(runs.map((r) => r.blocks)));
    expect([s.minSeconds, s.maxSeconds]).toEqual([Math.min(...seconds), Math.max(...seconds)]);
    for (const r of runs) expect([r.feeTx, r.reactionTx, r.markTx].every((h) => HASH.test(h)), `change ${r.change}`).toBe(true);
  });

  it("refuses a record of another shape, or a change neither marked nor kept", () => {
    const raw = JSON.parse(readFileSync(new URL("../../../../reactive/deployments/platform-latency-base-sepolia.json", import.meta.url), "utf8"));
    expect(() => readLatency({ ...raw, schema: "despell-platform-latency/2" })).toThrow(/schema/u);
    expect(() => readLatency({ ...raw, runs: [{ ...raw.runs[0], result: "missing" }] })).toThrow(/change 1 was missing/u);
    expect(getAddress(raw.origin.hook)).toBe(platformLatency.hook);
  });
});
