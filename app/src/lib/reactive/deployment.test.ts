import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { PLATFORM, REHEARSAL } from "./deployment";
import { BASE_SEPOLIA_ID, LASNA_ID } from "./platform";

type Step = { chainId: number; step: string; block: number; contract?: string; hash: string };
type Record = {
  schema: string;
  chains: { base: { chainId: number }; lasna: { chainId: number } };
  contracts: { [name: string]: { chainId: number; address: string } };
  wiring: { [check: string]: boolean };
  deployment: Step[];
  visit: { poolId: string };
};

/** The record the deployment script wrote, as the contracts' commit has it (1ec5374). */
const record = JSON.parse(readFileSync(new URL("../../../../reactive/deployments/platform-base-sepolia.json", import.meta.url), "utf8")) as Record;

describe("the deployed platform", () => {
  it("is the site's: no rehearsal line", () => {
    expect(REHEARSAL).toBeNull();
    expect(PLATFORM).not.toBeNull();
  });

  it("has every address the deployment recorded, on the chain it recorded", () => {
    expect(record.schema).toBe("despell-platform/1");
    expect([record.chains.base.chainId, record.chains.lasna.chainId]).toEqual([BASE_SEPOLIA_ID, LASNA_ID]);
    const p = PLATFORM!;
    const ours = { OpenFeeHook: [p.hook, BASE_SEPOLIA_ID], WatchTank: [p.tank, BASE_SEPOLIA_ID], PoolGuardV2: [p.guard, BASE_SEPOLIA_ID], PoolTester: [p.tester, BASE_SEPOLIA_ID], GuardedSwap: [p.guardedSwap, BASE_SEPOLIA_ID], PoolReflexV2: [p.reflex, LASNA_ID] };
    expect(Object.keys(record.contracts).sort()).toEqual(Object.keys(ours).sort());
    for (const [name, [address, chainId]] of Object.entries(ours)) {
      expect(getAddress(record.contracts[name].address), name).toBe(address);
      expect(record.contracts[name].chainId, name).toBe(chainId);
    }
  });

  it("reads its history from the blocks the hook and PoolReflexV2 were deployed at", () => {
    const hook = record.deployment.filter((s) => s.chainId === BASE_SEPOLIA_ID && s.step.endsWith(":OpenFeeHook"));
    const reflex = record.deployment.filter((s) => s.chainId === LASNA_ID && s.contract && getAddress(s.contract) === PLATFORM!.reflex);
    expect(hook).toHaveLength(1);
    expect(reflex).toHaveLength(1);
    expect(PLATFORM!.fromBlock).toBe(BigInt(hook[0].block));
    expect(PLATFORM!.lasnaFromBlock).toBe(BigInt(reflex[0].block));
    // Nothing of the platform's came before those blocks, so no change is left out of the history.
    expect(Math.min(...record.deployment.filter((s) => s.chainId === BASE_SEPOLIA_ID).map((s) => s.block))).toBeLessThanOrEqual(hook[0].block);
    expect(Math.min(...record.deployment.filter((s) => s.chainId === LASNA_ID).map((s) => s.block))).toBe(reflex[0].block);
  });

  it("was wired as the record checked", () => {
    expect(Object.keys(record.wiring).length).toBeGreaterThan(0);
    expect(Object.entries(record.wiring).filter(([, ok]) => !ok)).toEqual([]);
  });
});
