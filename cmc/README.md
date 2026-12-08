# cmc — one stock, many wrappers, ranked by what $100 actually buys, and bought on the same page

Part of the CoinMarketCap API hackathon entry (RWA track). **Live: [lab.despell.io/cmc](https://lab.despell.io/cmc)**. Pick a tokenized stock, see its wrappers ranked by what $100 of USDC really buys, and buy the one you want with your own wallet, on that page.

**Demo video (under 3 minutes): [youtu.be/N4dWEzQLfhY](https://youtu.be/N4dWEzQLfhY)**

DeSpell is an existing product. What is new for this hackathon is everything in this folder and the lab app's `/cmc` page: the CoinMarketCap RWA integration, the ranking, and the buy card.

For a stock such as `NVDA` it:

1. lists the tokenized stocks worth comparing from CoinMarketCap's RWA API (`/v5/real-world-assets/assets/list`, by tokenized market cap): those with at least two wrappers you can buy with USDC on an EVM chain;
2. reads the stock's tokenized wrappers (`/v5/real-world-assets/quotes/latest`): each token, its issuer and its CMC price;
3. expands each token to the chains it lives on (`/v2/cryptocurrency/info`, `contract_address[]`), so a wrapper is one token on one chain;
4. asks LI.FI's quote API how many tokens $100 of USDC on that chain really buys, and what gas the route costs;
5. ranks the wrappers by received value and marks the top one "receives the most";
6. on [Buy], opens a card on the page that quotes the same route again for the visitor's own wallet and amount, simulates exactly the transactions the wallet will sign, and lets the visitor sign them one by one.

A wrapper that trades below the stock can still lose once you pay to get into it. That is why the ranking uses route cost, not the price gap alone.

## Quick start

You need Node 24 and pnpm 10 (`corepack enable` gives you the pinned pnpm), and a CoinMarketCap API key from [pro.coinmarketcap.com](https://pro.coinmarketcap.com). That key is the only one you need.

```bash
git clone https://github.com/DeSPELL-OFFICIAL/despell-router-lab.git
cd despell-router-lab
pnpm install --frozen-lockfile

# 1. The ranking in your terminal
cd cmc
CMC_PRO_API_KEY=<your key> pnpm compare NVDA

# 2. The page: pick a stock, see the ranking, buy with a browser wallet
cd ..
CMC_PRO_API_KEY=<your key> pnpm dev      # then open http://localhost:3000/cmc
```

The terminal run prints every NVIDIA wrapper CoinMarketCap lists (about 19 token-and-chain pairs), the reference price, when the prices and quotes were measured, and which wrapper receives the most for $100. Route quotes come from LI.FI's public API without a key: it allows 75 quotes per two hours, and ranking one stock uses about 13. Set `LIFI_API_KEY` if you run it often.

The buy card on the page signs on mainnet with real funds. Nothing moves until you approve each transaction in your own wallet.

## The numbers

For each wrapper, with `ref` = the reference price of the stock, and a quote that turns $100 into `tokensOut` with fees taken inside the route (`fees in`) and costs paid on top (`gas`, `fees on top`):

| Field | Formula |
| --- | --- |
| execution price | `($100 - fees in) / tokensOut`, the price this route pays per token |
| premium | `(execution price / ref - 1) * 100` |
| receives | `tokensOut * ref - (gas + fees on top)`, the stock exposure you hold |
| short | `$100 - receives`, always in ranking order |
| known cost | `gas + fees on top + fees in` |
| price gap | `short - known cost` = `tokensOut * (execution price - ref)`, negative when the route pays below `ref` |

`ref` defaults to CMC's `average_tokenized_price` for the asset, because the RWA endpoints do not return the exchange-listed stock price. Pass `referencePriceUsd` to use another one. One token is taken as one share. The wrapper's own CMC price is reported (`cmcPremiumPct`) but not used to rank: it can lag the price you would actually pay.

A route paying more than 3% away from `ref` (`maxPremiumPct`, 2 or 3 is sensible) is not ranked. Paying well below the stock is not a cheaper share: it is a token worth less than one share, a depeg, or a bad quote. Inside the band, a row paying more than 1% below the stock, or receiving more than it spent, is ranked but never marked best: if its token is not exactly one share, the discount is a loss. Rows within $0.05 of the best (`tieUsd`) are marked as tied. If any quote failed or came back without its cost fields, `incomplete` counts those rows and no row is marked best.

Rows that cannot be ranked are kept and listed last, with the reason:

| Reason | Meaning |
| --- | --- |
| `no_contract` | CMC lists the token but gives no contract address (or no info at all) |
| `non_evm_chain` | Solana, TON: no EVM route quote |
| `unsupported_chain` | EVM or unrecognised chain with no quote source wired yet |
| `no_route` | LI.FI answered 404: no route for this pair |
| `quote_failed` | rate limit (after one retry), server error or network drop; makes the ranking incomplete |
| `quote_incomplete` | gas or a fee without a valid, non-negative USD amount, or a fee that does not say whether it is included; makes the ranking incomplete |
| `premium_out_of_band` | the route pays more than `maxPremiumPct` away from the stock |

## Picking the stock

The picker lists up to 30 tokenized stocks by tokenized market cap, keeping those with at least two wrappers a buyer could route into from USDC on an EVM chain. The list costs three CoinMarketCap calls (RWA assets list, RWA quotes, cryptocurrency info; one credit each at this size) and is kept for an hour. Without `?symbol=` the page shows the first stock on the list; a symbol outside the list is never measured, so a visitor cannot spend credits or quotes on arbitrary tickers. Each stock's measurement costs two CoinMarketCap calls and one LI.FI quote per wrapper, and is kept for 5 minutes. The page says what each measurement cost.

## Buying on this page

[Buy X] on a row opens a card under it. On Ethereum, BNB Smart Chain, Base, Arbitrum and X Layer the card buys the wrapper on its own chain, with USDC, from the visitor's browser wallet:

1. **Connect and switch.** Any EIP-6963 browser wallet; the card asks to switch to the row's chain.
2. **Pick an amount.** 1, 10 or 100 USDC (1 by default).
3. **A quote for this wallet.** The server asks LI.FI's `/v1/quote` again, with the visitor's address as sender and receiver and the picked amount, on the row's chain only, slippage 0.5% for the whole route (`slippageScope=route`, one minimum the transaction enforces), no fee of ours. It refuses an answer that is not exactly that trade: another chain, another token in or out, another sender or receiver, a contract other than LI.FI's Diamond, or native value attached (`src/buy-quote.ts`). It also refuses a route whose guaranteed minimum, valued at CoinMarketCap's reference price, is more than 5% below what is paid: the ranking only shows routes within 3%, so a worse one is not the route the list showed. The LI.FI key, when set, stays on the server.
4. **The plan.** At most two transactions: a USDC approval for exactly the amount, to LI.FI's Diamond (skipped when that allowance is already there), then the swap LI.FI returned, sent to the same Diamond. The Diamond's address per chain (`src/buy-quote.ts`) and USDC per chain (`src/chains.ts`) are fixed in this repository.
5. **Simulate before the button turns on.** The card simulates the remaining transactions from the visitor's address on a public RPC (`eth_simulateV1`, viem `simulateCalls` with asset changes). The sign button turns on only when exactly the picked amount of USDC leaves the wallet, at least the quote's minimum of the wrapper arrives, nothing else leaves, and the wallet holds about twice the simulated gas. A revert, any other outflow, a short balance, an expired quote or an RPC that cannot simulate keeps the button off and says why.
6. **Sign one by one.** Before each transaction the card simulates again; it stops signing a minute before the quote expires (quotes are good for three minutes and are not refreshed on their own, to save LI.FI's limit). If signing stops after the approval went through, the card says so: the Diamond may still spend exactly that amount, and the next quote uses it.
7. **What arrived.** The card reads the swap's receipt and shows the wrapper received and the explorer link. If a sent transaction cannot be confirmed, the card holds: nothing new can be signed until it is checked again or the page is reloaded.

Wrapper issuers often restrict who may hold their tokens (US persons are commonly excluded). The card says so; check the issuer's terms before you buy.

On the other chains the ranking quotes (Polygon, Optimism, Avalanche, Ink, HyperEVM) the row keeps the DeSpell link below as its way to buy.

### Evidence

- Rehearsal of the whole card on a fork of BNB Smart Chain (its wrappers are ordinary ERC-20 contracts and its USDC has 18 decimals): 10 USDC → NVDAx, approval then swap, signed by a test wallet in the page; USDC fell by exactly 10, NVDAx arrived above the minimum, and the Diamond's allowance was back to 0.
- Base's NVDAc is a B20 token, run by Base itself (its code is the single byte `0xef`), so a local fork cannot execute it. On Base the card was checked on mainnet without sending: the wallet was asked for the approval and declined it, and the same buy simulated on Base moved exactly 1 USDC out and at least the minimum of NVDAc in.
- First mainnet buy on Base, 2026-12-03 02:32 UTC: a test wallet bought NVDAc with 1 USDC through the card, after the two checks above passed. Approval of exactly 1 USDC to LI.FI's Diamond: [`0x4b9a0076…6592a443`](https://basescan.org/tx/0x4b9a0076ac78413e9bc370c005de0d6c1c3cc91001ad958e620c554b6592a443) (block 65373951). Swap through Nordstern Finance: [`0x48800f5b…666879f9`](https://basescan.org/tx/0x48800f5b342712774fd4fc7736d983fec6ce240427f5ff1e46392216666879f9) (block 65373964). Read back from the chain: USDC down by exactly 1, 0.00658059 NVDAc in (quote 0.00658071, minimum 0.00654781), the Diamond's allowance back to 0, gas 0.0000025 ETH.
- Second mainnet buy on Base, 2026-12-03 05:47 UTC, with the logos on the card (the one in the demo video): approval [`0x3dd062ed…8c7a6896`](https://basescan.org/tx/0x3dd062ed1728eea14017d358c4ba96e81c043247c4966ffa83ba48eb8c7a6896) (block 65432462), swap [`0xa078f003…8c65cfd5`](https://basescan.org/tx/0xa078f00338d33d5bfb29f4f6b8344b5f6bcea7aa07fa997e934ea6e08c65cfd5) (block 65432476). USDC down by exactly 1, 0.00655921 NVDAc in, the Diamond's allowance back to 0, gas 0.0000022 ETH.

## Buying through DeSpell

Every row also offers [Open in DeSpell]: the server asks DeSpell's public connector (MCP, `prepare_swap`) for a 15-minute link that opens the same trade, 100 USDC into that wrapper on its own chain, as a card in DeSpell. Whoever opens the link connects their own wallet there, sees the quote for that wallet, and signs or not.

- `src/despell.ts` asks `find_token` whether DeSpell can buy each ranked wrapper, and refuses any `prepare_swap` answer whose chain, token addresses or amount differ from the request, or whose link is not the connector's own site carrying only a handoff id.
- `src/view.ts` keeps "Receives the most" on the true best. If DeSpell cannot buy that wrapper, its DeSpell link is off with the reason and the first buyable candidate is marked "Most you can buy on DeSpell". The buy card on this page does not depend on DeSpell listing the token. With no best (a quote failed, or everything at the top trades too far below the stock), no row gets a badge and the page says why.
- The connector defaults to the production app, `https://app.despell.io/api/mcp`: a link signed there buys the real tokenized stock. Set `DESPELL_MCP_URL=https://test.despell.io/api/mcp` for DeSpell's test deployment. The page names which one it uses.

| Variable | Needed | What for |
| --- | --- | --- |
| `CMC_PRO_API_KEY` | yes | CoinMarketCap RWA and cryptocurrency info |
| `LIFI_API_KEY` | no | LI.FI quotes above the keyless limit (75 per two hours; ranking one stock uses about 13) |
| `DESPELL_MCP_URL` | no | DeSpell connector; production app by default |

Limits per server process: LI.FI quotes for the ranking come out of one budget (70 per two hours without a key, 80 a minute with one), and a stock is only measured when its quotes fit. CoinMarketCap credits: stocks other than the default one start at most 192 measurements a day (2 credits each, 384 a day), and the stock list costs 3 an hour (72 a day); a measurement that fails before CoinMarketCap counts a credit gives its place back. The default stock, the one `/cmc` opens with, is measured outside that cap so the page always goes on: at most once in 5 minutes while its ranking is complete (24 credits an hour, 576 a day), once a minute while a DeSpell check keeps failing (120 an hour). When a limit has no room, the page shows the stock's last measurement whose quotes all came back and when it will measure next; buy quotes are only taken against one measured in the last 30 minutes. Buy-card quotes take from the same budget, one each, and are capped at 30 a minute and, without a key, 20 per two hours. DeSpell links: at most 20 a minute. The server only accepts a row that the measured screen of the picked stock shows, and an amount from the card's chips.

The page reuses a stock's measurement: 5 minutes when complete, 1 minute when only a DeSpell check failed, 5, 10, 20, then 30 minutes while quotes keep failing (usually LI.FI's rate limit), when the page says when it will measure next, and 1 minute after an error.

## Logos

Each wrapper's logo is CoinMarketCap's own, from `/v2/cryptocurrency/info` (`aux=platform,logo`). It is kept only when it is exactly `https://s2.coinmarketcap.com/static/img/coins/64x64/<id>.png` with the token's own CMC id (`src/wrappers.ts`, `cmcLogo`); anything else is dropped and the token's letters are drawn instead. The visitor's browser loads that picture from CoinMarketCap's image host, with no referrer. Network and USDC logos are files in the app (`app/src/lib/hsk-logos/files/`), picked by chain id, and USDC only by its chain and address together (`app/src/lib/cmc-logos.ts`).

## What we thought of the CoinMarketCap API

Built on the Pro API with the RWA endpoints, November and December 2026.

What worked well:

- `/v5/real-world-assets/quotes/latest` gives every tokenized wrapper of a stock in one call, each with its issuer, price, market cap and 24h volume. That is the whole starting list for one stock, in one credit.
- `/v5/real-world-assets/assets/list` sorts stocks by tokenized market cap, which is exactly the order a picker wants, and asks for several assets in one call.
- `/v2/cryptocurrency/info` turns each token into its contract on every chain it is deployed on, so the jump from "a CMC token" to "something a wallet can buy" is one more call.
- The documentation is published as Markdown per endpoint with full response schemas, which made it quick to write typed clients and fixtures. The ID map endpoint costs no credits.
- The response envelope is the same everywhere (`data` plus `status` with `error_code`, `credit_count`), so one error path covers every call.

What we had to work around:

- The RWA quotes carry no exchange-listed price for the underlying stock, only the average of the tokenized prices. We use that average as the reference and say so on screen; a premium "against the stock" would be clearer with the real share price.
- RWA `tokens[]` has no chain or contract address, so a second call is needed. Chains then come as display names (`BNB Smart Chain (BEP20)`, `Robinhood Chain`) rather than chain ids, which we map by hand.
- `error_code` is a string (`"0"`) on the RWA endpoints and a number (`0`) on cryptocurrency info.
- The token list for NVIDIA includes a derivatives index entry with no contract and a market cap of 0, and some tokens have a null price. We keep both visible with a reason rather than drop them.
- It is not clear which tokens `average_tokenized_price` averages, or how: in our recorded response it matched neither the plain mean nor the market-cap or volume weighted mean of the listed token prices, with or without the derivatives entry.
- The keyless public API does not include the RWA endpoints, so even a quick look needs a key.

## Use

`cmc/` is a package of the root pnpm workspace (`@despell-lab/cmc`). Node 24 runs the TypeScript directly; there are no runtime dependencies. TypeScript is a dev dependency, only for type checking. The root `pnpm verify` runs this package's typecheck and tests with the rest.

```bash
# from the repository root
pnpm install --frozen-lockfile
pnpm --filter @despell-lab/cmc test        # fixtures only, no network
pnpm --filter @despell-lab/cmc typecheck

# live: CoinMarketCap + LI.FI (from cmc/)
CMC_PRO_API_KEY=... pnpm compare NVDA
node --env-file=<a file outside this repo> scripts/compare-live.ts NVDA --max-premium 2 --json out.json
```

The key is read only from the `CMC_PRO_API_KEY` environment variable and only sent as the `X-CMC_PRO_API_KEY` header. It is never stored in this repository.

```ts
import { compareWrappers, createCmcClient, createLifiQuoter } from "./src/index.ts";

const result = await compareWrappers({
  cmc: createCmcClient({ apiKey: process.env.CMC_PRO_API_KEY! }),
  quoter: createLifiQuoter(),
  symbol: "NVDA",
});
result.rows[0]; // the wrapper that receives the most
```

This package never signs or sends a transaction. Ranking quotes use a placeholder sender address and are only compared; a buy always gets a new quote for the buyer's own address, and the buyer's wallet signs it in the browser.

## Files

| File | What it does |
| --- | --- |
| `src/cmc.ts` | CoinMarketCap client and response types |
| `src/stocks.ts` | which tokenized stocks have at least two EVM wrappers to compare |
| `src/wrappers.ts` | token × chain grouping |
| `src/chains.ts` | CMC platform names to EVM chain ids; USDC per chain |
| `src/lifi.ts` | LI.FI route quotes for the ranking |
| `src/buy-quote.ts` | LI.FI quote for one buyer, checked to be exactly the trade asked for; LI.FI's Diamond per chain |
| `src/rank.ts` | premium, received value, short split, band, best and ties |
| `src/compare.ts` | the whole flow in one call |
| `src/format.ts` | plain-text table |
| `src/units.ts` | decimal amounts to integer base units, without floats |
| `src/despell.ts` | DeSpell connector: buyability and handoff links |
| `src/view.ts` | the list screen model: badges, buy states, folded rows |
| `src/screen.ts` | compare, check buyability, build the screen model |
| `test/fixtures/` | CMC and LI.FI responses recorded live, trimmed to the fields read |

The page and the buy card are in the lab app: `app/src/app/cmc/` (page, picker, list, buy card and its server actions) and `app/src/lib/cmc-buy/` (chains and RPCs, plan, simulation, what the card shows, what it does after signing).
