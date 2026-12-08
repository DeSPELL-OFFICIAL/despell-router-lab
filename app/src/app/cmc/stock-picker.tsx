import Link from "next/link";
import type { PickableStock } from "@despell-lab/cmc";
import "./stock-picker.css";

/*
  Pick the stock whose wrappers are compared. The list is CoinMarketCap's
  tokenized stocks by tokenized market cap, keeping those with two or more
  wrappers on an EVM chain we can quote. Plain links and a GET form, so it
  works before any script loads.
*/

/** How many stocks get a one-tap chip; every listed stock is in the menu. */
const CHIPS = 8;

const compactUsd = (v: number | null) =>
  v == null ? "" : ` · $${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v)} tokenized`;

export const stockHref = (symbol: string) => ({ pathname: "/cmc", query: { symbol } }) as const;

export function StockPicker({ stocks, current }: { stocks: PickableStock[]; current: string | null }) {
  const cur = current?.toUpperCase() ?? null;
  return (
    <nav className="cmc-picker" aria-label="Pick a tokenized stock">
      <ul className="cmc-picker-chips">
        {stocks.slice(0, CHIPS).map((s) => {
          const on = s.symbol.toUpperCase() === cur;
          return (
            <li key={s.rwaId}>
              <Link
                href={stockHref(s.symbol)}
                prefetch={false}
                className={on ? "cmc-chip is-on" : "cmc-chip"}
                aria-current={on ? "page" : undefined}
                title={`${s.name}: ${s.evmWrappers} wrappers on EVM chains`}
              >
                {s.symbol}
              </Link>
            </li>
          );
        })}
      </ul>
      <form action="/cmc" method="get" className="cmc-picker-form">
        <label htmlFor="cmc-stock" className="cmc-picker-label">
          All {stocks.length} stocks
        </label>
        {/* Keyed by the stock so a chip tap (client navigation) shows the new pick, not the old default. */}
        <select key={cur ?? "none"} id="cmc-stock" name="symbol" defaultValue={stocks.find((s) => s.symbol.toUpperCase() === cur)?.symbol ?? ""} className="cmc-select">
          {cur == null || !stocks.some((s) => s.symbol.toUpperCase() === cur) ? <option value="" disabled>Pick a stock</option> : null}
          {stocks.map((s) => (
            <option key={s.rwaId} value={s.symbol}>
              {s.symbol} · {s.name} · {s.evmWrappers} wrappers{compactUsd(s.tokenizedMarketCapUsd)}
            </option>
          ))}
        </select>
        <button type="submit" className="ds-btn is-secondary">
          Compare
        </button>
      </form>
    </nav>
  );
}
