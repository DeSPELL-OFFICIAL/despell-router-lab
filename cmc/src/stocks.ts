// Which tokenized stocks are worth comparing: the ones with at least two
// wrappers a buyer could route into from USDC on an EVM chain.
//
// CoinMarketCap's RWA list gives stocks with their tokenized market cap, but
// not their tokens; RWA quotes give the tokens, but not their chains; and
// cryptocurrency info gives the chains. So the list costs three calls, each
// one credit at this size (1 per 250 assets, 1 per 100 tokens):
//
//   GET /v5/real-world-assets/assets/list?asset_type=stock&sort=tokenized_market_cap&sort_dir=desc
//   GET /v5/real-world-assets/quotes/latest?rwa_id=<the candidates>
//   GET /v2/cryptocurrency/info?id=<their tokens>&aux=platform

import { USDC } from "./chains.ts";
import type { CmcClient } from "./cmc.ts";
import { groupWrappers, type Wrapper } from "./wrappers.ts";

export interface PickableStock {
  rwaId: number;
  symbol: string;
  name: string;
  tokenizedMarketCapUsd: number | null;
  /** Token-and-chain pairs on an EVM chain with a USDC to pay with: each costs one route quote to rank. */
  evmWrappers: number;
  /** Distinct issuers among those pairs. */
  issuers: number;
}

export interface StockList {
  stocks: PickableStock[];
  /** CMC server time of the RWA list call. */
  listedAt: string;
}

export interface ListStocksOptions {
  cmc: CmcClient;
  /** How many stocks, by tokenized market cap, to look at. 1 to 100; default 30. */
  candidates?: number;
  /** Fewest quotable EVM wrappers a stock needs to be listed. Default 2: one wrapper is nothing to compare. */
  minEvmWrappers?: number;
}

/** True when the ranking can ask for a route quote into this wrapper. */
export const isQuotable = (w: Wrapper): boolean =>
  w.listing === "deployed" && w.address != null && w.chainKind === "evm" && w.chainId != null && USDC[w.chainId] != null;

export async function listPickableStocks(opts: ListStocksOptions): Promise<StockList> {
  const candidates = opts.candidates ?? 30;
  if (!Number.isInteger(candidates) || candidates < 1 || candidates > 100) {
    throw new Error(`candidates must be a whole number from 1 to 100, got ${candidates}`);
  }
  const minEvmWrappers = opts.minEvmWrappers ?? 2;

  const list = await opts.cmc.rwaAssetsList({ assetType: "stock", sort: "tokenized_market_cap", sortDir: "desc", limit: candidates });
  // CMC sends has_tokens as null for some assets; only true is trusted.
  const withTokens = list.data.rwa_assets.filter((a) => a.asset_type === "stock" && a.has_tokens === true);
  if (withTokens.length === 0) return { stocks: [], listedAt: list.status.timestamp };

  const quotes = await opts.cmc.rwaQuotesLatest({ rwaIds: withTokens.map((a) => a.rwa_id) });
  const byId = new Map(quotes.data.rwa_assets.map((a) => [a.rwa_id, a]));
  const ids = [...new Set(quotes.data.rwa_assets.flatMap((a) => (a.tokens ?? []).map((t) => t.crypto_id)))];
  const info = ids.length > 0 ? (await opts.cmc.cryptoInfo(ids)).data : {};

  const stocks: PickableStock[] = [];
  const seen = new Set<string>();
  for (const listed of withTokens) {
    const asset = byId.get(listed.rwa_id);
    if (!asset) continue;
    // ?symbol= picks a stock, so a symbol is listed once: the larger one, which comes first.
    const key = asset.symbol.toUpperCase();
    if (seen.has(key)) continue;
    const quotable = groupWrappers(asset, info).filter(isQuotable);
    if (quotable.length < minEvmWrappers) continue;
    seen.add(key);
    stocks.push({
      rwaId: asset.rwa_id,
      symbol: asset.symbol,
      name: asset.name,
      tokenizedMarketCapUsd: listed.tokenized_market_cap,
      evmWrappers: quotable.length,
      issuers: new Set(quotable.map((w) => w.issuer ?? `#${w.cryptoId}`)).size,
    });
  }
  return { stocks, listedAt: list.status.timestamp };
}

/** The listed stock for a ?symbol= value (any case), or null. */
export function findStock(stocks: readonly PickableStock[], symbol: string): PickableStock | null {
  const wanted = symbol.trim().toUpperCase();
  return stocks.find((s) => s.symbol.toUpperCase() === wanted) ?? null;
}
