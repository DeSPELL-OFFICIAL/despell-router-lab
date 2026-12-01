# DeSpell Router Lab

Hackathon work for the [DeSpell](https://despell.io) AI router, built in the open from 2026-11-25. Dates are UTC.

DeSpell is an AI wallet: you say what you want, it shows one card with what leaves your wallet, what comes in, and the route, and nothing moves until you sign it. The router behind that card watches every pool it might send you through and tightens or closes a pool the moment something about it changes.

The DeSpell app itself is an existing private product. This repository holds only the parts built for the hackathons below, and it runs as its own app on its own domain.

| Folder | Hackathon | What it shows | Built |
| --- | --- | --- | --- |
| `app/` | All four | The web app at lab.despell.io: one page per hackathon, all built on the same signing card. | from 2026-11-25 |
| `reactive/` | Reactive Omni | A pool setting changes, and a Reactive contract marks that pool as narrowed on-chain within seconds. Quotes leave the marked pool out. | from 2026-11-25 |
| `xlayer/` | X Layer TapeOut | The router's pool judgment rules as a TapeOut NAND circuit on X Layer, so anyone can reproduce each judgment. | from 2026-11-25 |
| `cmc/` | CoinMarketCap API | Tokenized wrappers of one stock ranked by what you actually receive, using CMC RWA prices plus route cost. | from 2026-11-25 |
| `hsk/` | HashKey Chain Seoul | Designed to work like this: a seller router sells a swap route with a signed best-execution promise; the buyer checks it against its own quotes at the same Base block and signs a verdict that an escrow settles and HashKey Chain records.<br>Today (2026-12-01): three demo sellers run by DeSpell, bound by the hash of a promise that is not signed; the quotes, the same-block check and the buyer's signature over the verdict are real; the payment is simulated, the settlement escrow is not deployed, and the contract on HashKey Chain holds no record yet. | from 2026-11-30 |
| `ethglobal/` | ETHGlobal Agentic Markets | A card waiting for your signature is held when its pool changes, with a receipt saying why. | from 2026-12-03 (event start) |

## Rules this code keeps

- Money moves only when the user signs. Contracts and circuits here record, mark and check; they never spend for anyone.
- Marks only tighten. A pool is reopened only after test trades pass again, never because the pool flipped its setting back.
- No keys, API keys or seed phrases in this repository.

## The test-network swap card (`/swap`)

The shared card, live on two test networks: 10 USDC to ETH on Base Sepolia (Uniswap v4, the better of the two `reactive/` test pools, through the Universal Router and Permit2) and on GIWA Sepolia (Uniswap v3 SwapRouter02, WETH/USDC Mock).

- Browser wallets only (EIP-6963 and `window.ethereum`); no WalletConnect.
- Everything the card says about a transaction (amount sent, minimum received, recipient, each approval's spender, amount and expiry) is decoded from the bytes the wallet will sign (`app/src/lib/swap/decode.ts`). Approvals cover this swap's amount only.
- The sign button turns on only after those exact transactions pass a simulation (`eth_simulateV1`) and the page's own check is open. Each contest page passes that check as a gate: `pending` while it runs, `hold` to stop, `ok` to allow.
- A transaction the wallet sent but whose receipt could not be read keeps the card locked until its receipt is read again; a transaction replaced or cancelled in the wallet stops the card.
- Test USDC: on Base Sepolia from Circle's faucet. On GIWA Sepolia the USDC is a mock token anyone can mint, and the card offers that mint from your wallet. The mint is outside the signing card: it sends `mint(your address, 10 USDC)` to the mock token with value 0 and costs gas only.

## The HSK chat (`/hsk`)

A chat with a buying agent for the best-execution route market (`hsk/`). The model reads the request, talks, and calls the one tool the server opened at a time. After a verdict's signature the server runs the fixed steps itself and the words are its own; after a payment it does the same when the model is slow, busy or stops half way. Every number on a card comes from the tools, and the two signatures (the HSP payment and the verdict) go from the wallet to the card and from the card to the server, never through the model.

- It opens as a plain chat: one line, one input and a few things a person would type.
- Today (2026-12-01) the fee payment is simulated: the wallet signs a message that cannot move any token, so no fee moves. Nothing is settled either, because the settlement escrow is not deployed: a signed verdict says what the fee should do, and a signed refund returns nothing.
- Three demo sellers, run by DeSpell, answer a swap. Before paying, each shows only how close to the best it will be at block N and the hash of its promise; the pick follows from the hash of block N, and the card counts it again. The server chooses block N, so whoever runs it could ask again until the hash suits; the code does not, but nothing outside the server proves it. The route, its source and the promised amount are opened after the fee is paid, and must hash to what was shown before.
- The cards count the result themselves: the promised output against what the sold route gave, and where it ranks among the routes measured at that block. A tool answer that says otherwise keeps the sign button off. After a signed refund the person says which way on: swap on the best other route found in the check, or try another seller. The server reads that from their words; the model cannot choose.
- Same model settings as the DeSpell app (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`). Without them the chat says "LLM not configured" and stays closed.
- Public demo limits: requests per minute per address and per server, message and conversation size, and a daily model budget (`HSK_CHAT_*` in `.env.example`, small by default).
- State: the tools keep nothing between calls. Each answer hands back signed tokens for the commitment, comparison, payment and verdict (`hsk/README.md`, "State"); the page keeps them per commitment and sends them with the next call, the server fills them into the tools' arguments, and the model never sees them. So any server instance can answer any step. The quote-and-simulate tools share one per-minute counter across all three ways in.
- Limit: these counters live in each server process. On Vercel every instance has its own, so the real ceiling is a small multiple of the settings; the spending limit that holds across instances is the one set on the model provider's key.

## Run it

Node 24 and pnpm 10.

```sh
pnpm install
pnpm dev            # the app on http://localhost:3000
pnpm verify         # secret scan, lint, typecheck, tests, build (CI runs the same)
```

Each hackathon folder joins the pnpm workspace when it adds a `package.json`, either at its top or one level down (`reactive/web/package.json`). Its page in the app is `app/src/app/<folder>/page.tsx`. Environment variable names are listed in `.env.example`; values live only in the Vercel project.

## License

MIT
