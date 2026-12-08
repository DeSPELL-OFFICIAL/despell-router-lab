import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getContest } from "@/lib/contests";
import { CMC_SPEND_USD } from "@/lib/cmc-env";
import { getWrapperScreen } from "@/lib/cmc-screen";
import { isOpen } from "@/lib/open-tracks";
import { StockPicker } from "./stock-picker";
import { WrapperList } from "./wrapper-list";
import "./cmc.css";

export const metadata: Metadata = isOpen("cmc") ? { title: "CoinMarketCap API" } : {};

const timeUtc = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "a little later" : `${new Date(t).toISOString().slice(11, 16)} UTC`;
};
/** With the date: the day's measurement cap can hold a stock until tomorrow. */
const dayTimeUtc = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "a little later" : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

export default async function Page(props: PageProps<"/cmc">) {
  if (!isOpen("cmc")) notFound();
  await connection(); // prices are measured per request (through a shared cache), never at build time
  const c = getContest("cmc");
  const raw = (await props.searchParams).symbol;
  // ?symbol=A&symbol=B: the first one counts.
  const symbol = Array.isArray(raw) ? raw[0] : raw;
  const measured = await getWrapperScreen(symbol);

  const stocks = "stocks" in measured ? measured.stocks : null;
  const current = measured.kind === "screen" || measured.kind === "busy" ? measured.stock.symbol : null;
  const at = (measured.kind === "screen" || measured.kind === "busy") && measured.heldBy === "cmc_measures" ? dayTimeUtc : timeUtc;

  return (
    <main className="lab-main lab-narrow cmc-main">
      <p className="lab-eyebrow">{c.hackathon}</p>
      <h1 className="lab-h1">
        Same stock, many tokens. <em>Which one gives you the most for $100?</em>
      </h1>
      <p className="lab-lede">
        Pick a stock. CoinMarketCap&apos;s RWA data lists every tokenized wrapper of it and its issuer. Each one is quoted for {CMC_SPEND_USD}{" "}
        USDC on its own chain, and ranked by the stock you actually end up holding after the price gap and the route&apos;s gas and fees.
        Buy opens a card on this page: the trade is quoted again for your own wallet, simulated before each signature, and signed by you.
        Opening it in DeSpell is the other way.
      </p>

      {stocks && stocks.length > 0 && <StockPicker stocks={stocks} current={current} />}

      {measured.kind === "setup" && (
        <div className="ds-sum is-plain" role="status">
          <div className="ds-sum-head">
            <span className="ds-sum-mark">i</span>
            <span className="ds-sum-title">{measured.message}</span>
          </div>
        </div>
      )}
      {measured.kind === "unknown_symbol" && (
        <div className="ds-sum is-plain" role="status" data-state="unknown-symbol">
          <div className="ds-sum-head">
            <span className="ds-sum-mark">i</span>
            <span className="ds-sum-title">
              {measured.symbol ? <b>{measured.symbol}</b> : "That"} is not one of the stocks listed here: tokenized stocks on CoinMarketCap with two or more
              wrappers on an EVM chain. Pick one above.
            </span>
          </div>
        </div>
      )}
      {measured.kind === "busy" && (
        <div className="ds-sum is-partial" role="status" data-state="busy">
          <div className="ds-sum-head">
            <span className="ds-sum-mark">!</span>
            <span className="ds-sum-title">
              {measured.heldBy === "cmc_measures" ? (
                <>This server has measured as many stocks as its CoinMarketCap credits allow for the day, so {measured.stock.symbol} is not measured yet.</>
              ) : (
                <>
                  Ranking {measured.stock.symbol} needs {measured.stock.evmWrappers} route quotes, and this server has used its share of LI.FI&apos;s quote
                  limit for now.
                </>
              )}{" "}
              Try it after {at(measured.opensAt)}, or pick a stock measured in the last few minutes.
            </span>
          </div>
        </div>
      )}
      {measured.kind === "error" && (
        <div className="ds-sum is-stop" role="alert">
          <div className="ds-sum-head">
            <span className="ds-sum-mark">!</span>
            <span className="ds-sum-title">Could not compare the wrappers right now. Try again in a few minutes.</span>
          </div>
        </div>
      )}
      {measured.kind === "screen" && measured.stale && (
        <div className="ds-sum is-partial" role="status" data-state="stale">
          <div className="ds-sum-head">
            <span className="ds-sum-mark">!</span>
            <span className="ds-sum-title">
              This is the ranking measured at {at(measured.screen.quotedAt)}.{" "}
              {measured.heldBy === "cmc_measures"
                ? "This server has measured as many stocks as its CoinMarketCap credits allow for the day"
                : "This server has used its share of LI.FI's quote limit for now"}
              , so {measured.stock.symbol} is measured again after {at(measured.backingOffUntil ?? "")}.
            </span>
          </div>
        </div>
      )}
      {measured.kind === "screen" && (
        <WrapperList
          screen={measured.screen}
          connectorHost={measured.target.host}
          production={measured.target.production}
          backingOffUntil={measured.backingOffUntil}
          cost={measured.cost}
        />
      )}
    </main>
  );
}
