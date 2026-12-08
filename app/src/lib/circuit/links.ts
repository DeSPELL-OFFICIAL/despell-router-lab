import type { Route } from "next";

/** The live pins page for a pool, judged for a trade of `amountRaw` (the token in's base units). */
export function circuitPageHref(pool: string, amountRaw?: bigint): Route {
  return `/xlayer/pools/${pool.toLowerCase()}${amountRaw === undefined ? "" : `?amount=${amountRaw}`}` as Route;
}
