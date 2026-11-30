import { describe, expect, it } from "vitest";
import { POST } from "./route";

const call = (tool: string, body: string, ip: string) =>
  POST(new Request(`http://localhost/api/hsk/tools/${tool}`, { method: "POST", headers: { "x-forwarded-for": ip }, body }), { params: Promise.resolve({ tool }) });

describe("/api/hsk/tools limits", () => {
  it("gives each caller its own share of the measuring tools and counts only well-formed requests", async () => {
    // Malformed bodies use no slots.
    for (let i = 0; i < 10; i++) expect((await call("verdict", "{not json", "10.0.0.1")).status).toBe(400);
    // Six measuring calls a minute per address (a bad commitment id is refused by the tool without outside calls).
    for (let i = 0; i < 6; i++) expect((await call("verdict", JSON.stringify({ commitmentId: "c_x" }), "10.0.0.1")).status).toBe(200);
    expect((await call("verdict", JSON.stringify({ commitmentId: "c_x" }), "10.0.0.1")).status).toBe(429);
    // Another caller still has its share.
    expect((await call("verdict", JSON.stringify({ commitmentId: "c_x" }), "10.0.0.2")).status).toBe(200);
  });

  it("refuses a declared oversize body before reading it, and counts every request per caller", async () => {
    const big = POST(
      new Request("http://localhost/api/hsk/tools/hsp_status", { method: "POST", headers: { "x-forwarded-for": "10.0.0.9", "content-length": String(10_000_000) }, body: "{}" }),
      { params: Promise.resolve({ tool: "hsp_status" }) },
    );
    expect((await big).status).toBe(413);
    let last = 0;
    for (let i = 0; i < 125; i++) last = (await call("hsp_status", "{not json", "10.0.0.8")).status;
    expect(last).toBe(429);
  });
});
