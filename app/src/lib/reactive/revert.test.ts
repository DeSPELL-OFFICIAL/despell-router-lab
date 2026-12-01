import { describe, expect, it } from "vitest";
import { confirmRevert, type Replayed, type RevertDeps } from "./revert";

const POOL = `0x${"aa".repeat(32)}` as const;
const notOpen: Replayed = { ok: false, error: { name: "PoolNotOpen", args: [POOL, 2] } };
const tooLittle: Replayed = { ok: false, error: { name: "TooLittleReceived", args: [1n, 2n] } };
const TX = { block: 100n, index: 7 };

const deps = (before: Replayed | Error, after: Replayed | Error = { ok: true }, marks: readonly number[] | Error = []): RevertDeps => ({
  callAt: async (block) => {
    const r = block === 99n ? before : after;
    if (r instanceof Error) throw r;
    return r;
  },
  marksIn: async () => {
    if (marks instanceof Error) throw marks;
    return marks;
  },
});

describe("why a transaction reverted", () => {
  it("the pool error on the state it started from is the reason", async () => {
    expect(await confirmRevert(TX, deps(notOpen))).toEqual({ kind: "pool-not-open", poolId: POOL, status: 2 });
  });

  it("the pool error only at the end of the block counts when the mark came before the transaction", async () => {
    expect(await confirmRevert(TX, deps({ ok: true }, notOpen, [3]))).toEqual({ kind: "pool-not-open", poolId: POOL, status: 2 });
  });

  it("a mark after the transaction in the same block is not the reason", async () => {
    expect((await confirmRevert(TX, deps({ ok: true }, notOpen, [9]))).kind).toBe("not-confirmed");
    expect((await confirmRevert(TX, deps({ ok: true }, notOpen, []))).kind).toBe("not-confirmed");
  });

  it("another contract error is named as itself, never as a pool change", async () => {
    expect(await confirmRevert(TX, deps(tooLittle))).toEqual({ kind: "contract-error", name: "TooLittleReceived", args: [1n, 2n] });
    expect(await confirmRevert(TX, deps({ ok: true }, tooLittle))).toEqual({ kind: "contract-error", name: "TooLittleReceived", args: [1n, 2n] });
  });

  it("an unreadable state, an unknown error or a call that passes is not confirmed", async () => {
    expect((await confirmRevert(TX, deps(new Error("429")))).kind).toBe("not-confirmed");
    expect((await confirmRevert(TX, deps({ ok: true }, new Error("429")))).kind).toBe("not-confirmed");
    expect((await confirmRevert(TX, deps({ ok: true }, notOpen, new Error("429")))).kind).toBe("not-confirmed");
    expect((await confirmRevert(TX, deps({ ok: false, error: null }))).kind).toBe("not-confirmed");
    expect((await confirmRevert(TX, deps({ ok: true }, { ok: true }))).kind).toBe("not-confirmed");
  });
});
