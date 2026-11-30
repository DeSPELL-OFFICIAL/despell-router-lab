import { describe, expect, it } from "vitest";
import { httpRunner, toolsMode } from "./runner";

describe("tool runner", () => {
  it("uses the HTTP tools only over https or on localhost", () => {
    expect(toolsMode({})).toEqual({ kind: "stub" });
    expect(toolsMode({ HSK_TOOLS_URL: "http://localhost:3305/" })).toEqual({ kind: "http", base: "http://localhost:3305" });
    expect(toolsMode({ HSK_TOOLS_URL: "https://lab.despell.io" })).toEqual({ kind: "http", base: "https://lab.despell.io" });
    expect(toolsMode({ HSK_TOOLS_URL: "http://example.com" })).toEqual({ kind: "stub" });
  });

  it("posts the arguments to /api/hsk/tools/<tool> and turns a broken answer into a refusal", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const ok = httpRunner("http://localhost:3305", (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return Response.json({ ok: true, card: { kind: "verdict" } });
    }) as typeof fetch);
    expect((await ok("verdict", { commitmentId: "c_1" })).ok).toBe(true);
    expect(calls[0][0]).toBe("http://localhost:3305/api/hsk/tools/verdict");
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ commitmentId: "c_1" });
    const broken = httpRunner("http://localhost:3305", (async () => new Response("<html>")) as unknown as typeof fetch);
    expect(await broken("verdict", {})).toMatchObject({ ok: false, error: "tools_unavailable" });
    expect(await ok("../x", {})).toMatchObject({ ok: false, error: "unknown_tool" });
  });
});
