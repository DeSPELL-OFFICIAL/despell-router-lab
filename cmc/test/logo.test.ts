import assert from "node:assert/strict";
import { test } from "node:test";
import { createCmcClient } from "../src/cmc.ts";
import { compareWrappers } from "../src/compare.ts";
import type { RouteQuoter } from "../src/lifi.ts";
import { buildWrapperScreen } from "../src/view.ts";
import { cmcLogo, groupWrappers } from "../src/wrappers.ts";
import { cryptoInfoNvda, fakeFetch, rwaQuotesNvda } from "./helpers.ts";

/*
  A token's logo is CMC's own picture for that very token id, from
  /v2/cryptocurrency/info. Anything else is dropped, and the page draws the
  token's letters instead.
*/

const NVDAC = 42461;
const url = (id: number | string, size = "64x64") => `https://s2.coinmarketcap.com/static/img/coins/${size}/${id}.png`;

test("a logo is kept only when it is CMC's 64 px picture for the same token id", () => {
  assert.equal(cmcLogo(NVDAC, url(NVDAC)), url(NVDAC));
  for (const logo of [
    url(1), // another token's picture
    url(`0${NVDAC}`),
    url(NVDAC, "128x128"),
    `http://s2.coinmarketcap.com/static/img/coins/64x64/${NVDAC}.png`,
    `https://s2.coinmarketcap.com.evil.example/static/img/coins/64x64/${NVDAC}.png`,
    `https://evil.example/static/img/coins/64x64/${NVDAC}.png`,
    `${url(NVDAC)}?x=1`,
    `${url(NVDAC)}#x`,
    ` ${url(NVDAC)}`,
    `https://s2.coinmarketcap.com/static/img/coins/64x64/${NVDAC}.svg`,
    `javascript:alert(1)//${url(NVDAC)}`,
    "",
    null,
    undefined,
    NVDAC,
    { href: url(NVDAC) },
  ]) {
    assert.equal(cmcLogo(NVDAC, logo), null, String(logo));
  }
});

const infoWithLogos = () => {
  const env = cryptoInfoNvda();
  for (const [id, meta] of Object.entries(env.data!)) meta.logo = url(id);
  // One token answers with another token's picture: it gets none.
  env.data![String(NVDAC)]!.logo = url(1);
  return env;
};

test("each deployment of a token carries the token's logo, and a token without one carries none", () => {
  const wrappers = groupWrappers(rwaQuotesNvda().data!.rwa_assets[0]!, infoWithLogos().data!);
  const withLogo = wrappers.filter((w) => w.listing === "deployed" && w.cryptoId !== NVDAC);
  assert.ok(withLogo.length > 0);
  for (const w of withLogo) assert.equal(w.logo, url(w.cryptoId), w.symbol);
  const nvdac = wrappers.filter((w) => w.cryptoId === NVDAC);
  assert.ok(nvdac.length > 0);
  for (const w of nvdac) assert.ok(!("logo" in w), "a wrong picture is not kept");

  // The recorded info has no logos (it was asked without them): no row gets a logo key.
  for (const w of groupWrappers(rwaQuotesNvda().data!.rwa_assets[0]!, cryptoInfoNvda().data!)) assert.ok(!("logo" in w), w.symbol);
});

test("a ranked row carries its token's logo", async () => {
  const f = fakeFetch({
    "/v5/real-world-assets/quotes/latest": { body: rwaQuotesNvda() },
    "/v2/cryptocurrency/info": { body: infoWithLogos() },
  });
  const quoter: RouteQuoter = async ({ spendUsd }) => ({ tokensOut: (0.69 * spendUsd) / 100, gasUsd: 0.02, extraFeeUsd: 0, feeUsd: 0.25, tool: "fake", source: "lifi" });
  const result = await compareWrappers({ cmc: createCmcClient({ apiKey: "test-key-not-real", fetch: f.fetch }), quoter, symbol: "NVDA" });
  const screen = buildWrapperScreen(result, new Map());
  assert.ok(screen.rows.length > 0);
  const ids = new Map(result.rows.map((r) => [`${r.wrapper.chainId}:${r.wrapper.address?.toLowerCase()}`, r.wrapper.cryptoId]));
  for (const row of screen.rows) {
    const id = ids.get(`${row.chainId}:${row.address.toLowerCase()}`);
    assert.equal(row.logo, id === NVDAC ? undefined : url(id!), row.key);
  }
  assert.equal(f.seen.find((s) => s.url.pathname === "/v2/cryptocurrency/info")!.url.searchParams.get("aux"), "platform,logo");
});
