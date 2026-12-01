import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHskTools, stateSigner } from "./tools";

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

describe("relay mode without its settlement escrow", () => {
  afterEach(() => vi.unstubAllGlobals());
  const RELAY = { HSK_HSP_MODE: "relay", HSK_RELAY_URL: "http://127.0.0.1:1", HSK_RELAY_SHARED_SECRET: "r".repeat(40), HSK_STATE_SECRET: SECRET, HSK_SETTLEMENT_CHAIN_ID: "11155111" };
  const FULL = { ...RELAY, HSK_SETTLEMENT_RPC_URL: "http://127.0.0.1:1", HSK_SETTLEMENT_ESCROW: "0x00000000000000000000000000000000000000e5" };
  const offers = async (env: Record<string, string>, rpc: (method: string) => unknown) => {
    vi.stubGlobal("fetch", async (_u: unknown, init: { body: string }) => {
      const { id, method } = JSON.parse(init.body) as { id: number; method: string };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: rpc(method) }));
    });
    return buildHskTools(env).run("seller_offers", { sellToken: "USDC", buyToken: "WETH", amount: "4", chainId: 8453 });
  };
  const down = () => {
    throw new Error("down");
  };

  it("tells a network it could not read apart from an escrow that is not there", async () => {
    expect(await offers(FULL, down)).toEqual({ ok: false, error: "settlement_unread", message: "The settlement network could not be read just now. Try again in a moment." });
    expect(await offers(FULL, (m) => (m === "eth_chainId" ? "0xaa36a7" : "0x"))).toMatchObject({ ok: false, error: "hsp_not_configured" });
    // No RPC set is a setting that is missing, not a read that failed.
    expect(await offers(RELAY, down)).toMatchObject({ ok: false, error: "hsp_not_configured" });
    expect(await offers({ ...RELAY, HSK_SETTLEMENT_ESCROW: FULL.HSK_SETTLEMENT_ESCROW }, down)).toMatchObject({ ok: false, error: "hsp_not_configured" });
  });
});
