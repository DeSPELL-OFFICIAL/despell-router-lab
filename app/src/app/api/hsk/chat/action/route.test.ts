import { afterEach, describe, expect, it, vi } from "vitest";
import { maxDuration, POST } from "./route";
import { maxDuration as chatMaxDuration } from "../route";
import { maxDuration as toolsMaxDuration } from "../../tools/[tool]/route";

const post = (body: string, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/hsk/chat/action", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));

describe("/api/hsk/chat/action", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("has the same function settings as the chat and the tools routes", () => {
    expect(maxDuration).toBe(60);
    expect(chatMaxDuration).toBe(60);
    expect(toolsMaxDuration).toBe(60);
  });

  it("closes with the chat, refuses a body over 64 KB, and passes only the cards' own steps", async () => {
    vi.stubEnv("LLM_BASE_URL", "");
    vi.stubEnv("LLM_API_KEY", "");
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "");
    expect((await post("{}")).status).toBe(503);
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "1");
    expect((await post(JSON.stringify({ action: "hsp_status", args: { pad: "x".repeat(70_000) } }))).status).toBe(413);
    expect((await post("{}", { "content-length": String(1_000_000) })).status).toBe(413);
    expect((await post(JSON.stringify({ action: "seller_commitment", args: {} }))).status).toBe(400);
    const res = await post(JSON.stringify({ action: "hsp_status", args: { commitmentId: "c_0", flowId: "f_0", payToken: "x" } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, error: "unknown_flow" });
  });
});
