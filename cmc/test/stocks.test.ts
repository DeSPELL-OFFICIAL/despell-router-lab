import assert from "node:assert/strict";
import { test } from "node:test";
import { createCmcClient } from "../src/cmc.ts";
import { findStock, listPickableStocks } from "../src/stocks.ts";
import { cryptoInfoStocks, fakeFetch, rwaAssetsListStocks, rwaQuotesStocks } from "./helpers.ts";

const recorded = (overrides: Record<string, { status?: number; body: unknown }> = {}) => {
  const f = fakeFetch({
    "/v5/real-world-assets/assets/list": { body: rwaAssetsListStocks() },
    "/v5/real-world-assets/quotes/latest": { body: rwaQuotesStocks() },
    "/v2/cryptocurrency/info": { body: cryptoInfoStocks() },
    ...overrides,
  });
  return { f, cmc: createCmcClient({ apiKey: "test-key-not-real", fetch: f.fetch }) };
};

test("lists stocks with two or more quotable EVM wrappers, in tokenized market cap order", async () => {
  const { f, cmc } = recorded();
  const list = await listPickableStocks({ cmc });

  // HON has has_tokens null and is never asked about; BNC has one quotable wrapper.
  assert.deepEqual(
    list.stocks.map((s) => [s.symbol, s.evmWrappers]),
    [
      ["NVDA", 13],
      ["TSLA", 15],
      ["NBIS", 3],
    ],
  );
  const nvda = list.stocks[0]!;
  assert.equal(nvda.rwaId, 2);
  assert.equal(nvda.name, "Nvidia Corp");
  assert.ok(nvda.issuers >= 2 && nvda.issuers <= nvda.evmWrappers);
  assert.equal(list.listedAt, "2026-12-02T16:45:11.743Z");

  // Three calls, and the quotes call asks only for the stocks that have tokens.
  assert.deepEqual(
    f.seen.map((r) => r.url.pathname),
    ["/v5/real-world-assets/assets/list", "/v5/real-world-assets/quotes/latest", "/v2/cryptocurrency/info"],
  );
  assert.equal(f.seen[0]!.url.searchParams.get("limit"), "30");
  assert.equal(f.seen[1]!.url.searchParams.get("rwa_id"), "2,14,254,3066");
});

test("NVDA's count matches the wrappers the ranking quotes", async () => {
  // compare.test: NVIDIA sends 13 wrappers to the quoter (Solana, TON and Robinhood Chain are skipped).
  const { cmc } = recorded();
  const list = await listPickableStocks({ cmc });
  assert.equal(findStock(list.stocks, "NVDA")?.evmWrappers, 13);
});

test("minEvmWrappers can raise or lower the bar", async () => {
  assert.deepEqual(
    (await listPickableStocks({ cmc: recorded().cmc, minEvmWrappers: 4 })).stocks.map((s) => s.symbol),
    ["NVDA", "TSLA"],
  );
  assert.deepEqual(
    (await listPickableStocks({ cmc: recorded().cmc, minEvmWrappers: 1 })).stocks.map((s) => s.symbol),
    ["NVDA", "TSLA", "NBIS", "BNC"],
  );
});

test("a symbol is listed once, for the larger asset", async () => {
  const list = rwaAssetsListStocks();
  const quotes = rwaQuotesStocks();
  // Give TSLA's slot NVDA's ticker: the second NVDA must not shadow the first.
  list.data!.rwa_assets.find((a) => a.symbol === "TSLA")!.symbol = "NVDA";
  quotes.data!.rwa_assets.find((a) => a.symbol === "TSLA")!.symbol = "NVDA";
  const { cmc } = recorded({
    "/v5/real-world-assets/assets/list": { body: list },
    "/v5/real-world-assets/quotes/latest": { body: quotes },
  });
  const stocks = (await listPickableStocks({ cmc })).stocks;
  assert.deepEqual(
    stocks.map((s) => [s.symbol, s.rwaId]),
    [
      ["NVDA", 2],
      ["NBIS", 254],
    ],
  );
});

test("no stock with tokens: no further calls", async () => {
  const list = rwaAssetsListStocks();
  for (const a of list.data!.rwa_assets) a.has_tokens = false;
  const { f, cmc } = recorded({ "/v5/real-world-assets/assets/list": { body: list } });
  assert.deepEqual((await listPickableStocks({ cmc })).stocks, []);
  assert.equal(f.seen.length, 1);
});

test("candidates stays within what one list call returns", async () => {
  const { cmc } = recorded();
  await assert.rejects(listPickableStocks({ cmc, candidates: 0 }), /1 to 100/);
  await assert.rejects(listPickableStocks({ cmc, candidates: 101 }), /1 to 100/);
});

test("findStock matches any case and ignores spaces", async () => {
  const { stocks } = await listPickableStocks({ cmc: recorded().cmc });
  assert.equal(findStock(stocks, " tsla ")?.rwaId, 14);
  assert.equal(findStock(stocks, "BNC"), null);
  assert.equal(findStock(stocks, ""), null);
});
