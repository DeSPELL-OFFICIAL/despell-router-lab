import { describe, expect, it } from "vitest";
import { stateSigner } from "./tools";

// Test-only state secret: plain repeated letters, nothing random.
const SECRET = "a".repeat(40);

describe("stateSigner", () => {
  it("on Vercel, signs only with HSK_STATE_SECRET and refuses without it", () => {
    expect(stateSigner({ VERCEL: "1" })).toBeNull();
    expect(stateSigner({ VERCEL: "1", HSK_STATE_SECRET: "short" })).toBeNull();
    const a = stateSigner({ VERCEL: "1", HSK_STATE_SECRET: SECRET });
    const b = stateSigner({ VERCEL: "1", HSK_STATE_SECRET: SECRET });
    // Two instances with the same secret read each other's state.
    expect(b?.read("c", a?.sign("c", { cid: "c_1" }, 60)).ok).toBe(true);
  });

  it("rotates: a token signed with the old secret still reads while it is listed", () => {
    const old = stateSigner({ VERCEL: "1", HSK_STATE_SECRET: SECRET });
    const rotated = stateSigner({ VERCEL: "1", HSK_STATE_SECRET: `new-${SECRET},${SECRET}` });
    expect(rotated?.read("p", old?.sign("p", { cid: "c_1" }, 60)).ok).toBe(true);
  });

  it("off Vercel, uses a random secret per process when none is set", () => {
    const local = stateSigner({});
    expect(local).not.toBeNull();
    expect(stateSigner({})?.read("c", local?.sign("c", { cid: "c_1" }, 60)).ok).toBe(false);
  });
});
