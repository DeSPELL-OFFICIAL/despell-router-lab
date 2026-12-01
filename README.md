# DeSpell Route Market

Ask for a swap. DeSpell buys a route under a best-execution promise, checks it at the same block, and you sign the verdict that decides the fee.

An entry for HashKey Chain Seoul, track **Agent Payments & A2A Settlement (HSP)**. [Live demo](https://lab.despell.io/hsk) · [proof page](https://lab.despell.io/hsk/proof) · detail in [hsk/README.md](hsk/README.md). Dates are UTC.

This repository also holds other DeSpell experiments. This README covers the HSP entry only: `hsk/`, and the `/hsk` pages of `app/`.

## Why: paid is not best

An agent payment checks that the payment arrived as promised: the right payee, the right amount, not expired. It does not check that what was bought was the best that could be had. A seller can hand over a valid swap route that gives the buyer less than another route at the same block, and the payment shows nothing. Route Market makes that check by machine and at one block, and the route fee follows the verdict you sign.

## How it goes

1. **You say it.** In plain words, such as "Swap 4 USDC to WETH on Base". The model reads the request and calls one tool the server has opened; every number on a card comes from the tools, never from the model.
2. **Sealed offers.** Three sellers are asked at Base block N, and each that has an offer makes a promise there. Before you pay you see their names and, for each offer, how close to the best it will be and the hash of its promise. The route, its source and the promised amount stay sealed. The buyer's own quotes are taken at the same moment and sealed too.
3. **The block picks.** The hash of block N picks the seller, and the card counts the pick again.
4. **You pay through HSP.** One signed transfer (EIP-3009) to the settlement escrow, not to the seller, and a second confirmation before it is submitted.
5. **Same-block check.** The promise is opened and must match the hash you saw. The sold route, the seller's other routes and your quotes are all measured again at block N (`eth_simulateV1`).
6. **You sign the verdict:** buy (the seller gets the fee), partial (it is split) or refund (it comes back). A broken promise is a refund however the route ranked.
7. **Settle.** You send the settlement; the escrow splits the fee by the signed verdict.
8. **Record.** The same verdict, with its comparison inside, can be written on HashKey Chain (177), from your wallet, once per order.
9. **Swap.** You sign the swap on Base. It is quoted again for your wallet and simulated, so what you get can differ from the promise, which is about block N. After a refund you say which way on: swap on the best other route found, or try another seller. The server reads that from your words; the model cannot choose.

Three demo sellers, **run by DeSpell**, are asked: Alder (LI.FI), Birch (OpenOcean) and Cedar (Uniswap v3). One with no offer that time sells nothing. They are not a market of independent sellers, and none is told to sell badly.

## Where HSP is used

- The relay (`hsk/relay/`) is the only caller of HSP QA's MCP tools: the order, the prepare, your signature, the submit, then the payment's status until `payment-safe`. Only then is the order registered in the escrow. It runs on a fixed-IP server, which HSP QA allows.
- The relay holds the router key and the registrar key; the app holds neither and signs nothing for anyone. The promise's hash is on the order, and the amount you sign is the one HSP names (100021, 100021, 100031 and 100021 units for the four orders opened on 2026-12-01, each for 0.10 USD; why is not known to us).
- HSP is its QA environment, on Ethereum Sepolia, a test network, with Circle's test USDC. A deployment without the relay runs HSP simulated and says so on its cards.

## Today, 2026-12-01

| Works | Does not, or not yet |
| --- | --- |
| The quotes, the simulation at block N and the buyer's signature over the verdict are real | The sellers are three demo sellers run by DeSpell; the same server runs them and takes the buyer's quotes |
| HSP QA payments with test USDC, registered and settled by an escrow on Ethereum Sepolia | No real money moves in the fee: no production HSP, no mainnet USDC |
| Three orders from payment to settlement: a partial, a buy and a refund, paid and signed by our own test wallet and not by a user | Three orders do not show that every order will |
| Swaps of real tokens on Base after two of them | Only Base USDC to WETH, 1 to 100 USDC; cross-chain routes are out of scope |
| A record on HashKey Chain (177) of the refund verdict | The verdicts of the other two orders are not recorded |

## Proof

Everything is on the [proof page](https://lab.despell.io/hsk/proof), which reads the chains again. Order 1, 2 and 3 are Live order 1, 2 and 3 there. All on Ethereum Sepolia unless it says Base or HashKey Chain.

| Order | Payment, registration, settlement | Verdict | Swap on Base |
| --- | --- | --- | --- |
| 1 | [paid](https://sepolia.etherscan.io/tx/0xb3d6725c41dfe90f76fb91686ea50e44d3a864da0f1a43ce2f85cdf834e33214) 0.100021, [registered](https://sepolia.etherscan.io/tx/0x5a7c6bd92949337870d6eccfafaa803c4a7ad90478c9804c84a5e8e7b999f09f), [settled](https://sepolia.etherscan.io/tx/0x36f2bfdef9e5af916c2e8a5561186b1e7842a8afea2f76d6ef43bd938c7accca) | partial: 0.092019 to the seller, 0.008002 back | not sent |
| 2 | [paid](https://sepolia.etherscan.io/tx/0x3d59700e4bc77dc47067e20e1becfae0564045bf7e2f19e8aa70e46347bade26) 0.100031, [registered](https://sepolia.etherscan.io/tx/0x4bc534cd3cd0faa1586b20bf36f8de178144ba9fc0c1a2da4eb79b8e63675bda), [settled](https://sepolia.etherscan.io/tx/0x9385380eb7306ab1585a12612b52349e477905f29658b4fef2570f00c39ff26c) | buy: all to the seller | 2 USDC [swapped](https://base.blockscout.com/tx/0x56d94e972ae42e3ba5bd85fd5a0c8f5d4638536b019f3ec72817d22366864277) through LI.FI |
| 3 | [paid](https://sepolia.etherscan.io/tx/0x9b29a049fd7e51dc82e4eb5490a25e73e2e4ed284cba1092e262faa00e92a087) 0.100021, [registered](https://sepolia.etherscan.io/tx/0xaabcade2809df5dfd1f2e579427beebee584cb14125129f8df5f05cdec53fb77), [settled](https://sepolia.etherscan.io/tx/0xb98ff311a68aaf5ce01972ae54b509f02f7fe418a6c3d3f50cb248fe00a17a7e) | refund: all back | 2 USDC [swapped](https://base.blockscout.com/tx/0xa55b59e0582152bb48454cbd274ce9849ebace3cdcec3ad1d0091eb0e6befafc) through KyberSwap |

- Order 3's signed comparison: 30 bps under the best route measured at Base block 64650804. Its refund verdict was [recorded](https://hsk.blockscout.com/tx/0x0c3813f03d84bab5fa4a206263a3ff6990dc0823eda8549e0fc870c790c8e239) on HashKey Chain from the same wallet, afterwards and outside the recorded run of the demo, on 2026-12-01. The settlement network and transaction that record names are the sender's word: the buyer's signature does not cover them.
- Contracts: the settlement escrow on Ethereum Sepolia [`0x39d871ec48E04c7B3bB8D3769745591D17CD7284`](https://eth-sepolia.blockscout.com/address/0x39d871ec48E04c7B3bB8D3769745591D17CD7284) and the record contract on HashKey Chain (177) [`0x321dB6a8b9eB320c761a8f801FE4757e60f2484A`](https://hsk.blockscout.com/address/0x321dB6a8b9eB320c761a8f801FE4757e60f2484A), both source verified.
- An order before these three was prepared and stopped before its payment was signed.

## Run it

Node 24 and pnpm 10.

```sh
pnpm install
pnpm dev            # the app on http://localhost:3000, the chat at /hsk
pnpm verify         # secret scan, lint, typecheck, tests, build (CI runs the same)
```

Environment variable names are listed in `.env.example`; the app's values live only in the Vercel project, and the relay's on its own server. Without a model key the chat says "LLM not configured" and stays closed, and the cards can be seen with the scripted model and stand-in tools (`HSK_CHAT_STUB_MODEL=1`, off production). The public demo has small limits on requests, conversation size and model budget (`HSK_CHAT_*`).

## Folders

| Folder | What it holds |
| --- | --- |
| [`hsk/`](hsk/README.md) | The market: promise, same-block comparison, verdict, HSP client and tool runner, with its tests |
| [`hsk/relay/`](hsk/relay/README.md) | The HSP relay server |
| `hsk/contracts/` | `BestExecutionEscrow` (Foundry): settlement by the signed verdict, and the record on 177 |
| `app/` | The web app. `/hsk` is the chat and its cards (signed in your own wallet), `/hsk/proof` the proof page |

## Limits

- The same server runs the sellers and takes the buyer's quotes, and it chooses block N, so whoever runs it could ask again until the hash suits. The code does not, but nothing outside the server proves it.
- The escrow cannot see Base. It checks that the order's buyer signed the verdict, not that the comparison is right.
- The 10 bps allowance for the buyer's quotes decides a lot. How it was measured is in [hsk/README.md](hsk/README.md#3-verify_best_execution).
- A fee without a verdict stays in the escrow until a day after it was registered, and then anyone can return it to the buyer.
- Cards fail closed: a field that does not match, a signature that does not recover or a simulation that did not pass turns the card off. Money moves only when you sign, and there are no keys, API keys or seed phrases in this repository.
- The demo's request counters live in each server process. On Vercel every instance has its own, so the real ceiling is a small multiple of the settings; the limit that holds across instances is the spending limit on the model provider's key.

## Before and during

DeSpell, an AI wallet with a public beta at [app.despell.io](https://app.despell.io), its MCP server and its routing engine existed before and are not in this repository. The repository was started on 2026-11-25; this entry (`hsk/`, `/hsk` and `/hsk/proof`) is in its history from 2026-11-30. The idea was prototyped earlier in the hackathon in DeSpell's private repository and moved here with changes.

## License

MIT
