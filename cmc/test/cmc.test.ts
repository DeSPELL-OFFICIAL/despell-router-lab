import assert from "node:assert/strict";
import { test } from "node:test";
import { CmcError, createCmcClient } from "../src/cmc.ts";
import { cryptoInfoNvda, fakeFetch, rwaAssetsListStocks, rwaQuotesNvda, rwaQuotesStocks } from "./helpers.ts";

const KEY = "test-key-not-real";

test("RWA quotes call sends the key only as a header and the symbol as a query", async () => {
  const f = fakeFetch({ "/v5/real-world-assets/quotes/latest": { body: rwaQuotesNvda() } });
  const cmc = createCmcClient({ apiKey: KEY, fetch: f.fetch });
  const res = await cmc.rwaQuotesLatest({ symbol: "NVDA" });

  assert.equal(res.data.rwa_assets[0]?.symbol, "NVDA");
  const req = f.seen[0]!;
  assert.equal(req.url.searchParams.get("symbol"), "NVDA");
  assert.equal(req.headers["x-cmc_pro_api_key"], KEY);
  assert.ok(!req.url.toString().includes(KEY), "key must not be in the URL");
});

test("crypto info asks by id with platform data and the logo", async () => {
  const f = fakeFetch({ "/v2/cryptocurrency/info": { body: cryptoInfoNvda() } });
  const cmc = createCmcClient({ apiKey: KEY, fetch: f.fetch });
  const res = await cmc.cryptoInfo([36992, 38093]);

  assert.ok(res.data["36992"]);
  assert.equal(f.seen[0]!.url.searchParams.get("id"), "36992,38093");
  assert.equal(f.seen[0]!.url.searchParams.get("aux"), "platform,logo");
});

test("CMC error envelopes become CmcError without leaking the key", async () => {
  const f = fakeFetch({
    "/v5/real-world-assets/quotes/latest": {
      status: 401,
      body: { status: { timestamp: "t", error_code: "1002", error_message: "API key missing.", elapsed: 1, credit_count: 0 } },
    },
  });
  const cmc = createCmcClient({ apiKey: KEY, fetch: f.fetch });
  await assert.rejects(cmc.rwaQuotesLatest({ symbol: "NVDA" }), (err: unknown) => {
    assert.ok(err instanceof CmcError);
    assert.equal(err.code, "1002");
    assert.equal(err.httpStatus, 401);
    assert.ok(!err.message.includes(KEY));
    return true;
  });
});

test("a 200 with a non-zero error_code is still an error", async () => {
  const f = fakeFetch({
    "/v5/real-world-assets/quotes/latest": {
      body: { data: null, status: { timestamp: "t", error_code: 400, error_message: "Invalid value", elapsed: 1, credit_count: 0 } },
    },
  });
  const cmc = createCmcClient({ apiKey: KEY, fetch: f.fetch });
  await assert.rejects(cmc.rwaQuotesLatest({ symbol: "NOPE" }), CmcError);
});

test("a missing key fails before any request", () => {
  assert.throws(() => createCmcClient({ apiKey: "" }), /CMC_PRO_API_KEY/);
});

test("RWA assets list asks for stocks by tokenized market cap, key only in the header", async () => {
  const f = fakeFetch({ "/v5/real-world-assets/assets/list": { body: rwaAssetsListStocks() } });
  const cmc = createCmcClient({ apiKey: KEY, fetch: f.fetch });
  const res = await cmc.rwaAssetsList({ assetType: "stock", sort: "tokenized_market_cap", sortDir: "desc", limit: 30 });

  assert.equal(res.data.rwa_assets[0]?.symbol, "NVDA");
  const q = f.seen[0]!.url.searchParams;
  assert.equal(q.get("asset_type"), "stock");
  assert.equal(q.get("sort"), "tokenized_market_cap");
  assert.equal(q.get("sort_dir"), "desc");
  assert.equal(q.get("limit"), "30");
  assert.equal(f.seen[0]!.headers["x-cmc_pro_api_key"], KEY);
  assert.ok(!f.seen[0]!.url.toString().includes(KEY));
});

test("RWA assets list refuses a limit the API does not take", () => {
  const cmc = createCmcClient({ apiKey: KEY, fetch: fakeFetch({}).fetch });
  assert.throws(() => cmc.rwaAssetsList({ limit: 251 }), /1 to 250/);
  assert.throws(() => cmc.rwaAssetsList({ limit: 0 }), /1 to 250/);
});

test("RWA quotes can ask for several assets by id in one call", async () => {
  const f = fakeFetch({ "/v5/real-world-assets/quotes/latest": { body: rwaQuotesStocks() } });
  const cmc = createCmcClient({ apiKey: KEY, fetch: f.fetch });
  await cmc.rwaQuotesLatest({ rwaIds: [2, 7, 11] });

  assert.equal(f.seen[0]!.url.searchParams.get("rwa_id"), "2,7,11");
  assert.equal(f.seen[0]!.url.searchParams.get("symbol"), null);
  assert.throws(() => cmc.rwaQuotesLatest({ rwaIds: [] }), /at least one/);
});
