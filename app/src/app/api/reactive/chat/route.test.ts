import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, maxDuration, POST } from "./route";

/* The route around handleReactiveChat (server.test.ts): closed without a model, the gate, and the body's size. No request here reaches the model or the chain. */

const post = (body: string, ip: string, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/reactive/chat", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, ...headers }, body }));

describe("/api/reactive/chat route", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("has the /hsk chat's time, and is closed without a model", async () => {
    expect(maxDuration).toBe(60);
    vi.stubEnv("LLM_BASE_URL", "");
    vi.stubEnv("LLM_API_KEY", "");
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "");
    expect((await post("{}", "10.0.0.1")).status).toBe(503);
    expect(await GET().json()).toEqual({ open: false, scripted: false });
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "1");
    expect(await GET().json()).toEqual({ open: true, scripted: true });
    vi.stubEnv("VERCEL_ENV", "production");
    expect(await GET().json()).toEqual({ open: false, scripted: false });
  });

  it("refuses a body over 256 KB and one that is not JSON", async () => {
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "1");
    expect((await post("x".repeat(300_000), "10.0.0.2")).status).toBe(413);
    expect((await post("{}", "10.0.0.2", { "content-length": String(1_000_000) })).status).toBe(413);
    expect((await post("not json", "10.0.0.2")).status).toBe(400);
  });

  it("says how many seconds are left after too many messages in a minute", async () => {
    vi.stubEnv("HSK_CHAT_STUB_MODEL", "1");
    vi.stubEnv("HSK_CHAT_RPM", "6");
    for (let i = 0; i < 6; i++) expect((await post("not json", "10.0.0.3")).status).toBe(400);
    const res = await post("not json", "10.0.0.3");
    expect(res.status).toBe(429);
    const body = (await res.json()) as { message: string; retryAfter: number };
    expect(body.retryAfter).toBeGreaterThanOrEqual(59);
    expect(body.retryAfter).toBeLessThanOrEqual(60);
    expect(body.message).toBe(`Too many messages just now. Try again in ${body.retryAfter} s.`);
    expect(res.headers.get("retry-after")).toBe(String(body.retryAfter));
    // Another caller has its own minute.
    expect((await post("not json", "10.0.0.4")).status).toBe(400);
  });
});
