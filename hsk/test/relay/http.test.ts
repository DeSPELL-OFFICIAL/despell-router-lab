import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { bearerTokenOf, createMinuteLimiter, relayKeyMatches } from "../../relay/auth.ts";
import { MAX_BODY_BYTES } from "../../relay/http.ts";
import { readRelayConfig } from "../../relay/config.ts";
import { generatePrivateKey } from "viem/accounts";
import { SECRET, call, startHarness } from "./harness.ts";

test("every route answers 401 without the shared secret, before routing and before HSP", async () => {
  const h = await startHarness();
  try {
    const before = h.fake.stats().httpRequests;
    for (const [method, path] of [
      ["GET", "/v1/tools"],
      ["GET", "/v1/router"],
      ["POST", "/v1/orders"],
      ["GET", "/v1/nowhere"],
    ] as const) {
      assert.equal((await call(h.url, method, path, method === "POST" ? {} : undefined, null)).status, 401, `${path} without a header`);
      assert.equal((await call(h.url, method, path, method === "POST" ? {} : undefined, "Bearer wrong")).status, 401, `${path} with a wrong secret`);
      assert.equal((await call(h.url, method, path, method === "POST" ? {} : undefined, `Basic ${SECRET}`)).status, 401, `${path} not as Bearer`);
    }
    assert.equal(h.fake.stats().httpRequests, before);
    const tools = await call(h.url, "GET", "/v1/tools");
    assert.equal(tools.status, 200);
    assert.equal(tools.body.all_present, true);
  } finally {
    await h.close();
  }
});

test("past the per-minute limit: 429 with Retry-After", async () => {
  const h = await startHarness({ ratePerMinute: 2 });
  try {
    assert.equal((await call(h.url, "GET", "/v1/router")).status, 200);
    assert.equal((await call(h.url, "GET", "/v1/router")).status, 200);
    const limited = await call(h.url, "GET", "/v1/router");
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    h.advance(61_000);
    assert.equal((await call(h.url, "GET", "/v1/router")).status, 200);
  } finally {
    await h.close();
  }
});

test("review note 6: status reads have their own, larger limit, so the app's 3-second polling does not starve payments", async () => {
  const h = await startHarness({ ratePerMinute: 2 });
  try {
    for (let i = 0; i < 6; i += 1) assert.notEqual((await call(h.url, "GET", "/v1/orders/no-such-flow")).status, 429, `read ${i}`);
    assert.equal((await call(h.url, "GET", "/v1/router")).status, 200);
    assert.notEqual((await call(h.url, "POST", "/v1/orders", {})).status, 429);
    assert.notEqual((await call(h.url, "POST", "/v1/orders", {})).status, 429);
    assert.equal((await call(h.url, "POST", "/v1/orders", {})).status, 429, "calls that reach HSP keep the set limit");
  } finally {
    await h.close();
  }
});

test("bodies over 64 KB, bad JSON, unknown routes, wrong methods and flow ids outside the shape", async () => {
  const h = await startHarness();
  try {
    assert.equal((await call(h.url, "POST", "/v1/orders", "x".repeat(MAX_BODY_BYTES + 1))).status, 413);
    assert.equal((await call(h.url, "POST", "/v1/orders", "{not json")).status, 400);
    assert.equal((await call(h.url, "GET", "/v1/nowhere")).status, 404);
    assert.equal((await call(h.url, "GET", "/v1/orders")).status, 405);
    assert.equal((await call(h.url, "GET", "/v1/orders/...")).status, 404, "dots only");
    assert.equal((await call(h.url, "GET", "/v1/orders/a%2Fb")).status, 404);
    assert.equal((await call(h.url, "GET", "/v1/orders/no-such-flow")).body.error, "flow_not_found");
    assert.equal((await call(h.url, "GET", "/v1/orders/a%3Ab")).body.error, "flow_not_found", "an encoded colon is a flow id");
  } finally {
    await h.close();
  }
});

test("a chunked body with no declared length is cut at 64 KB too", async () => {
  const h = await startHarness();
  try {
    const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${h.url}/v1/orders`, { method: "POST", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json", "transfer-encoding": "chunked" } }, (res) => {
        let text = "";
        res.on("data", (c: Buffer) => (text += c.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      });
      req.on("error", reject);
      const piece = "x".repeat(8 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent < MAX_BODY_BYTES * 4) {
          sent += piece.length;
          if (!req.write(piece)) return void req.once("drain", pump);
        }
        req.end();
      };
      pump();
    });
    assert.equal(status, 413);
    assert.equal(JSON.parse(body).error, "body_too_large");
    assert.equal(h.fake.stats().toolCalls.create_order ?? 0, 0);
  } finally {
    await h.close();
  }
});

test("bearer parsing and constant-time comparison", () => {
  assert.equal(bearerTokenOf(`Bearer ${SECRET}`), SECRET);
  assert.equal(bearerTokenOf(["Bearer a", "Bearer b"]), null);
  assert.equal(bearerTokenOf("Bearer a b"), null);
  assert.equal(relayKeyMatches(SECRET, SECRET), true);
  assert.equal(relayKeyMatches(`${SECRET}x`, SECRET), false);
  assert.equal(relayKeyMatches("", SECRET), false);
  const limiter = createMinuteLimiter(1, () => 0);
  assert.equal(limiter.take(0).ok, true);
  assert.deepEqual(limiter.take(30_000), { ok: false, retryAfterSec: 30 });
});

test("settings: secrets required, keys distinct, loopback only, RPC and escrow together; problems never print values", () => {
  const router = generatePrivateKey();
  const registrar = generatePrivateKey();
  const base = {
    HSK_RELAY_SHARED_SECRET: SECRET,
    HSK_ROUTER_PRIVATE_KEY: router,
    HSK_REGISTRAR_PRIVATE_KEY: registrar,
    HSK_MERCHANT_NAME: "Test Team",
    STATE_DIRECTORY: "/tmp/relay-ledger",
  };
  const good = readRelayConfig(base);
  assert.ok(good.ok);
  assert.equal(good.config.port, 3103);
  assert.equal(good.config.host, "127.0.0.1");
  assert.equal(good.config.escrow, null);

  const bad = readRelayConfig({
    ...base,
    HSK_RELAY_SHARED_SECRET: "short",
    HSK_REGISTRAR_PRIVATE_KEY: router,
    HSK_AGENT_HOST: "0.0.0.0",
    HSK_SETTLEMENT_RPC_URL: "https://rpc.invalid",
    HSK_HSP_MCP_URL: "http://hsp.invalid/",
  });
  assert.ok(!bad.ok);
  const text = bad.problems.join("\n");
  for (const name of ["HSK_RELAY_SHARED_SECRET", "HSK_REGISTRAR_PRIVATE_KEY", "HSK_AGENT_HOST", "HSK_ESCROW_ADDRESS", "HSK_HSP_MCP_URL"]) assert.match(text, new RegExp(name));
  assert.equal(text.includes(router), false);
  assert.equal(text.includes("short"), false);
  assert.ok(!readRelayConfig({}).ok);

  // Review note 4: zero and the curve order pass a hex check but are not keys. Refused by name, value never printed.
  const order = (1n << 256n) - 0x14551231950b75fc4402da1732fc9bebfn;
  for (const key of [`0x${"0".repeat(64)}`, `0x${order.toString(16)}`, `0x${(order + 5n).toString(16)}`]) {
    const read = readRelayConfig({ ...base, HSK_ROUTER_PRIVATE_KEY: key });
    assert.ok(!read.ok, key.slice(0, 6));
    assert.match(read.problems.join(";"), /HSK_ROUTER_PRIVATE_KEY is not a valid/);
    assert.equal(read.problems.join(";").includes(key.slice(2, 20)), false);
    assert.equal(read.problems.join(";").includes(BigInt(key).toString()), false);
  }
});
