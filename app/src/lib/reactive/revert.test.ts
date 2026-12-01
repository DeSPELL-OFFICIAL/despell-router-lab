import { describe, expect, it } from "vitest";
import { confirmRevert, type Replayed, type RevertDeps } from "./revert";

const POOL = `0x${"aa".repeat(32)}` as const;
const marked: Replayed = { ok: false, error: { name: "PoolNotOpen", args: [POOL, 2] } };
const changed: Replayed = { ok: false, error: { name: "PoolChangeNotReported", args: [POOL, 2n, 1n] } };
const ok: Replayed = { ok: true };
const tx = { block: 100n, index: 5 };

/** `states`: what the call does on the end state of each block. */
function deps(states: Record<number, Replayed | Error>, events: number[] | Error = []): RevertDeps {
  return {
    callAt: async (block) => {
      const s = states[Number(block)];
      if (s instanceof Error) throw s;
      return s;
    },
    eventsIn: async () => {
      if (events instanceof Error) throw events;
      return events;
    },
  };
}

describe("why a swap reverted", () => {
  it("is the pool only when the contract's own error says so on the state it ran on", async () => {
    expect(await confirmRevert(tx, deps({ 99: marked }))).toEqual({ kind: "pool-marked", poolId: POOL, status: 2 });
    expect(await confirmRevert(tx, deps({ 99: changed }))).toEqual({ kind: "pool-changed", poolId: POOL, change: 2, reported: 1 });
  });

  it("is confirmed inside one block only by a change or mark before the transaction", async () => {
    expect(await confirmRevert(tx, deps({ 99: ok, 100: changed }, [4]))).toMatchObject({ kind: "pool-changed" });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: marked }, [2, 9]))).toMatchObject({ kind: "pool-marked" });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: changed }, [6]))).toMatchObject({ kind: "not-confirmed" });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: changed }, []))).toMatchObject({ kind: "not-confirmed" });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: changed }, new Error("429")))).toMatchObject({ kind: "not-confirmed" });
  });

  it("names any other error the contract gave, and guesses none", async () => {
    expect(await confirmRevert(tx, deps({ 99: { ok: false, error: { name: "Expired", args: [1n] } } }))).toEqual({ kind: "contract-error", name: "Expired", args: [1n] });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: { ok: false, error: { name: "TooLittleReceived", args: [2n, 1n] } } }))).toMatchObject({ kind: "contract-error", name: "TooLittleReceived" });
    expect(await confirmRevert(tx, deps({ 99: { ok: false, error: null } }))).toMatchObject({ kind: "not-confirmed" });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: ok }))).toMatchObject({ kind: "not-confirmed" });
    expect(await confirmRevert(tx, deps({ 99: new Error("missing trie node") }))).toEqual({ kind: "not-confirmed", why: "the state it ran on could not be read" });
    expect(await confirmRevert(tx, deps({ 99: ok, 100: new Error("429") }))).toEqual({ kind: "not-confirmed", why: "the state it ran on could not be read" });
  });
});
