import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch as runsOn } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, proxy } from "./proxy";
import { NAMES } from "./lib/track-names.fixture";

const SITE = "https://lab.despell.io";
const CLOSED = ["/ethglobal", "/swap", "/card", "/%73wap"];
const OPEN = ["/hsk", "/hsk/proof", "/api/hsk/chat", "/api/hsk/tools", "/api/hsk/tools/seller_offers"];

const REQUESTS: { name: string; init: { method?: string; headers?: Record<string, string>; body?: string } }[] = [
  { name: "GET", init: {} },
  { name: "HEAD", init: { method: "HEAD" } },
  { name: "POST", init: { method: "POST", body: "x=1" } },
  { name: "RSC", init: { headers: { rsc: "1" } } },
  { name: "prefetch", init: { headers: { rsc: "1", "next-router-prefetch": "1" } } },
  { name: "server action", init: { method: "POST", headers: { "next-action": "0".repeat(42) }, body: "[]" } },
  { name: "forwarded server action", init: { method: "POST", headers: { "next-action": "0".repeat(42), "x-action-forwarded": "1" }, body: "[]" } },
];

describe("proxy", () => {
  it("answers 404 on every closed path, for every kind of request, and names nothing", async () => {
    for (const path of CLOSED) {
      for (const { name, init } of REQUESTS) {
        expect(runsOn({ config, nextConfig: {}, url: SITE + path }), path).toBe(true);
        const res = proxy(new NextRequest(SITE + path, init));
        expect(res.status, `${name} ${path}`).toBe(404);
        expect(await res.text()).not.toMatch(NAMES);
        expect(JSON.stringify([...res.headers])).not.toMatch(NAMES);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-robots-tag")).toBe("noindex");
      }
    }
  });

  it("sends / to /hsk for now (307), whatever the request", () => {
    expect(runsOn({ config, nextConfig: {}, url: `${SITE}/` })).toBe(true);
    for (const { name, init } of REQUESTS) {
      const res = proxy(new NextRequest(`${SITE}/`, init));
      expect(res.status, name).toBe(307);
      expect(res.headers.get("location"), name).toBe(`${SITE}/hsk`);
    }
  });

  it("does not run on the open paths or on build files, so their requests are untouched", () => {
    for (const path of [...OPEN, "/_next/static/chunks/a.js", "/_next/image"]) expect(runsOn({ config, nextConfig: {}, url: SITE + path }), path).toBe(false);
  });

  it("lets other paths through", () => {
    for (const path of ["/icon.svg", "/nope", "/hskx", "/reactive", "/reactive/proof", "/api/reactive/trace", "/xlayer", "/xlayer/pools/0x1", "/cmc"]) expect(proxy(new NextRequest(SITE + path)).headers.get("x-middleware-next"), path).toBe("1");
  });

  it("keeps track names out of the matcher, which Next publishes to browsers", () => {
    expect(JSON.stringify(config)).not.toMatch(NAMES);
  });
});
