import { afterEach, describe, expect, it, vi } from "vitest";
import { maxDuration, POST } from "./route";
import { maxDuration as toolsMaxDuration } from "../tools/[tool]/route";

const card = (body: string, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/hsk/chat?card=1", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));

describe("/api/hsk/chat cards' steps (?card=1)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("shares the chat's route and function settings", () => {
    expect(maxDuration).toBe(60);
    expect(toolsMaxDuration).toBe(60);
  });

  it("closes with the chat, refuses a body over 128 KB, and passes only the cards' own steps", async () => {
    vi.stubEnv("LLM_BASE_URL", "");
    vi.stubEnv("LLM_API_KEY", "");
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "");
    expect((await card("{}")).status).toBe(503);
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "1");
    expect((await card(JSON.stringify({ action: "hsp_status", args: { pad: "x".repeat(140_000) } }))).status).toBe(413);
    expect((await card("{}", { "content-length": String(1_000_000) })).status).toBe(413);
    expect((await card(JSON.stringify({ action: "seller_offers", args: {} }))).status).toBe(400);
    // settle_and_record in its two shapes only, and the tools check the state and the signature again in both.
    const sig = `0x${"11".repeat(65)}`;
    const tx = `0x${"ab".repeat(32)}`;
    const shapes: Array<Record<string, unknown>> = [
      {},
      { commitmentId: "c_0" },
      { commitmentId: "c_0", settlementTx: tx },
      { commitmentId: "c_0", verdictSig: "0x12" },
      { commitmentId: 1, verdictSig: sig },
      { commitmentId: "c_0", verdictSig: sig, settlementTx: "0x12" },
      { commitmentId: "c_0", verdictSig: sig, settlementTx: null },
      { commitmentId: "c_0", verdictSig: sig, account: "0x" },
    ];
    for (const args of shapes) expect((await card(JSON.stringify({ action: "settle_and_record", args }))).status, JSON.stringify(args)).toBe(400);
    for (const more of [{}, { settlementTx: tx }]) {
      const settled = await card(JSON.stringify({ action: "settle_and_record", args: { commitmentId: "c_0", verdictSig: sig, ...more, state: { c: "x", v: "y" } } }));
      expect(settled.status).toBe(200);
      expect(await settled.json()).toMatchObject({ ok: false });
    }
    const res = await card(JSON.stringify({ action: "hsp_status", args: { commitmentId: "c_0", flowId: "f_0", payToken: "x" } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, error: "unknown_flow" });
  });

  it("runs a payment step with the state the chat handed back", async () => {
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "1");
    const chat = await POST(
      new Request("http://localhost/api/hsk/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.1.1.1" },
        body: JSON.stringify({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Buy WETH with 5 USDC on Base." }] }] }),
      }),
    );
    const stream = await chat.text();
    const outputs = stream
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)) as { type: string; output?: { state?: Record<string, string>; card?: { kind?: string; commitmentId?: string; flowId?: string } } })
      .filter((c) => c.type === "tool-output-available");
    const pay = outputs.find((c) => c.output?.card?.kind === "hsp_payment")?.output?.card;
    // The page keeps every answer's state for the commitment and sends it with the card's step.
    const state = Object.assign({}, ...outputs.map((c) => c.output?.state ?? {})) as Record<string, string>;
    expect(pay?.flowId).toBeTruthy();
    expect(state).toMatchObject({ c: expect.any(String), p: expect.any(String) });
    const res = await card(
      JSON.stringify({ action: "hsp_prepare", args: { commitmentId: pay!.commitmentId, flowId: pay!.flowId, state, payer: "0x5E1302529840C8e48dA74f6F4043C3BAA93Ce26E" } }),
      { "x-forwarded-for": "10.1.1.1" },
    );
    expect(await res.json()).toMatchObject({ ok: true });
  });
});
