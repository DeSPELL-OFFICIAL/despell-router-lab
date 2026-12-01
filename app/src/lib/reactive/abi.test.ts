import { parseAbi } from "viem";
import { describe, expect, it } from "vitest";
import hookJson from "@despell-lab/reactive/platform/abi/OpenFeeHook.json";
import { errorsAbi, guardedSwapAbi, hookAbi, pick } from "./abi";

describe("the platform's ABIs", () => {
  it("are the exported ones", () => {
    const fromExport = (hookJson as unknown[]).find((x) => (x as { name?: string }).name === "setFee");
    expect(hookAbi.find((x) => "name" in x && x.name === "setFee")).toBe(fromExport);
    expect(guardedSwapAbi.length).toBe(13);
  });

  it("fail the import when the contracts' ABI has no such item, or another shape of it", () => {
    for (const item of [
      "function notThere() view returns (uint256)",
      "function poolCount() returns (uint256)",
      "function poolCount() view returns (uint128)",
      "function setFee(bytes32 poolId, uint256 newFee) payable",
      "function setFee(bytes32 id, uint24 newFee) payable",
      "event FeeUpdated(bytes32 indexed poolId, uint64 change, uint24 oldFee, uint24 newFee)",
      "error ZeroFee(uint256 fee)",
    ]) {
      expect(() => pick("OpenFeeHook", hookJson, parseAbi([item] as never) as never), item).toThrow(/the exported ABI has no/u);
    }
  });

  it("list every error once, by signature", () => {
    const names = errorsAbi.map((x) => ("name" in x ? x.name : ""));
    expect(new Set(names).size).toBe(names.length);
    for (const n of ["PoolNotOpen", "PoolChangeNotReported", "TestFailed", "NotPoolOwner", "WrongWatchFee"]) expect(names).toContain(n);
  });
});
