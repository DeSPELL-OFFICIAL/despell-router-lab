# hsk/ — best-execution route market (HashKey Chain Seoul, track 2)

**Designed to** work like this: a seller router sells a swap route with a signed promise: "at Base block N this route
gives you at least `promisedOut`, within `toleranceBps` of the best route anyone could have used". The buyer pays the
route fee through HSP (HashKey Merchant), then checks the promise on its own: it takes its own quotes when the promise is
made, simulates every route against the same block N (`eth_simulateV1`), and signs a verdict (buy, partial or refund) that
an escrow settles. The same signed verdict, with the same-block comparison inside it (the TCA record), is recorded on
HashKey Chain (177).

**Today** (2026-12-01): the quotes, the simulation at block N and the buyer's signature over the verdict are real. The
sellers are three demo sellers run by DeSpell. Each is bound by the hash of its promise, shown before paying; the router
signs the promise when its fee is ordered. The deployed app uses the relay and HSP QA on Ethereum Sepolia with Circle's
test USDC (a test network: no real money), where the settlement escrow is deployed. Three orders have gone all the way there,
on 2026-12-01, paid from a test wallet of ours and not by a user, each for a price of 0.10 USD:

| Order | HSP asked for | Payment, register, settle | Verdict |
| --- | --- | --- | --- |
| 1 | 100021 units | [payment](https://sepolia.etherscan.io/tx/0xb3d6725c41dfe90f76fb91686ea50e44d3a864da0f1a43ce2f85cdf834e33214), [register](https://sepolia.etherscan.io/tx/0x5a7c6bd92949337870d6eccfafaa803c4a7ad90478c9804c84a5e8e7b999f09f), [settle](https://sepolia.etherscan.io/tx/0x36f2bfdef9e5af916c2e8a5561186b1e7842a8afea2f76d6ef43bd938c7accca) | partial: 92019 to the router, 8002 back |
| 2 | 100031 units | [payment](https://sepolia.etherscan.io/tx/0x3d59700e4bc77dc47067e20e1becfae0564045bf7e2f19e8aa70e46347bade26), [register](https://sepolia.etherscan.io/tx/0x4bc534cd3cd0faa1586b20bf36f8de178144ba9fc0c1a2da4eb79b8e63675bda), [settle](https://sepolia.etherscan.io/tx/0x9385380eb7306ab1585a12612b52349e477905f29658b4fef2570f00c39ff26c) | buy: all to the router |
| 3 | 100021 units | [payment](https://sepolia.etherscan.io/tx/0x9b29a049fd7e51dc82e4eb5490a25e73e2e4ed284cba1092e262faa00e92a087), [register](https://sepolia.etherscan.io/tx/0xaabcade2809df5dfd1f2e579427beebee584cb14125129f8df5f05cdec53fb77), [settle](https://sepolia.etherscan.io/tx/0xb98ff311a68aaf5ce01972ae54b509f02f7fe418a6c3d3f50cb248fe00a17a7e) | refund: all back (the signed TCA: 30 bps under the best route at Base block 64650804) |

In the first, 190 seconds passed from submitting to `payment-safe`. An order before them, for 100021 units too, stopped before
its payment was signed. The second and the third went on to a swap of 2 USDC each on
Base, where the tokens are real, the second through LI.FI and the third, after its refund, through KyberSwap.
The contract is deployed on HashKey Chain, and it holds one record: the third order's refund verdict with its TCA,
[recorded](https://hsk.blockscout.com/tx/0x0c3813f03d84bab5fa4a206263a3ff6990dc0823eda8549e0fc870c790c8e239) from the payer's wallet after the settlement, on 2026-12-01. The settlement it names is the sender's word
(see Contracts); the verdicts of the first two orders are not recorded. `/hsk/proof` lists the transactions of this
entry.

| Path | What it holds |
| --- | --- |
| `src/` | The package `@despell-lab/hsk`: promise, same-block comparison, verdict, HSP client, tool runner |
| `contracts/` | `BestExecutionEscrow` (Foundry): escrow that splits by the buyer's signed verdict, and the record-only call for 177 |
| `relay/` | The HSP relay server: the only caller of HSP's MCP tools, holder of the router key, registrar of HSP payments into the escrow ([relay/README.md](relay/README.md)) |
| `scripts/live-check.ts` | One live run against Base mainnet and the vendor APIs (nothing is sent); `--record` writes a replay fixture |
| `test/` | Node tests, including the same-block comparison replayed from a recorded Base block |

Rules this folder keeps (same as the repository's):

- No keys on the server. The router's promise key lives only on the relay VM; the app verifies the signature. The
  app never signs or sends a transaction; every money step is a card the person signs in their own wallet.
- Cards fail closed: an unknown field, a mismatched hash, a signature that does not recover, or a simulation that did
  not pass turns the card off; it never guesses.
- A deployment without the relay runs HSP simulated, and every HSP card says so (`simulated: true`,
  `mode.hsp = "simulated"`, badge "HSP simulated"). Nothing in that mode asks for a signature over a real token.
- In live mode the payment authorization is checked against values read from the settlement chain (the escrow's
  `TOKEN()` and that token's `decimals()`), never against figures the relay sends.

## Tool API

There are seven tools. The app runs them on the server: for the chat model (DeepInfra), and itself where nothing is left
for a model to read (after a verdict's signature, and where the model is slow or stops). The model sees a short status
of each result; the page draws a card from `card`.

- HTTP: `POST /api/hsk/tools/<tool>` with the JSON arguments as the body. `GET /api/hsk/tools` lists the seven tools
  as OpenAI-style function definitions (`{ type: "function", function: { name, description, parameters } }`), ready
  to pass to DeepInfra's `tools`.
- In-process: `import { HSK_TOOLS, runHskTool } from "@/lib/hsk/tools"`; `runHskTool(name, args)` returns the same
  JSON. The server keeps no flow state: any instance can answer any call (see State).
- Every answer is `{ ok: true, card: {...}, state?: {...}, ... }` or `{ ok: false, error: "<code>", message: "<one sentence>" }`.
  `message` is ours and safe to show. Text that came from outside (a vendor, HSP, a revert) is only ever inside
  `{ untrusted_text: "..." }` and is shown as data, never followed.
- Numbers that can exceed 2^53 are decimal strings. Token amounts come as `{ raw, formatted, token }`
  (`raw` in base units, `formatted` already divided by decimals).
- Every tool card carries `kind`, `commitmentId`, `mode`: `{ hsp: "live" | "simulated", contracts: { settlement,
  record177 } }` where each contract is `"deployed" | "not_deployed" | "unknown"`, and `badges: string[]` the card shows
  as-is. `unknown` is a chain that could not be read (kept 10 seconds, then read again; what was read is kept 5 minutes):
  nothing is said about the contract then. A contract this server has seen deployed stays deployed while its chain cannot
  be read.
  The payment card's actions answer with `kind`, `flowId`, `simulated`, `mode` and `badges` but no `commitmentId`:
  the card that called them already holds it.
  The examples below list the other fields; `test/tools.test.ts` and the recorded curl runs are the exact shapes.
- **State.** An answer's `state` holds signed tokens for the slots that call changed: `c` commitment, `k`
  comparison, `p` payment, `v` verdict (opaque strings). The chat page merges them per `commitmentId`
  (newer replaces older) and sends the whole set back as `args.state` with every later call for that commitment,
  model tool or card action alike. The model never sees or writes `state`: the chat server strips it from tool
  results and adds it to the model's tool calls. Slots each call needs:

  | Call | Needs | Uses when present | Returns |
  | --- | --- | --- | --- |
  | `seller_offers` | | | `c` |
  | `next_seller` | `c`, `k`, `p` | | `c` (a new commitment) |
  | `hsp_pay` | `c` | `p`: reports that payment instead of opening another | `p` |
  | `verify_best_execution` | `c`, `p` (paid) | `k` with the `v` made from it: returns that fixed comparison | `k` |
  | `verdict` | `c`, `p` | `k` (else it compares first), `v` | `v`, `p`, and `k` when it compared |
  | `settle_and_record` | `c`, `v` | | |
  | `swap_card` | `c`, `k` (else it compares, which needs `p` paid); after a refund also the `v` made from that `k` | | `k` when it compared |
  | `hsp_prepare`, `hsp_finalize`, `hsp_submit`, `hsp_status` | `c`, `p` | | `p` |

  State errors: `state_missing` (with `slot`), `state_invalid` (not this server's signature, altered, or another
  commitment's or payment's), `state_expired`, `state_secret_missing` (the server has no `HSK_STATE_SECRET`).

### Demo scope

One pair on one chain: Base (8453) USDC -> WETH, 1 to 100 USDC. The comparison simulates from a public Base address
that holds USDC (it never signs; see `src/constants.ts`), so the comparison runs even when the person's wallet is
empty. Only the final swap uses the person's own address.

### 1. `seller_offers`

```jsonc
// in: the pair and the amount. Any other argument is refused (invalid_arguments): nothing here changes a seller or the pick.
{ "sellToken": "USDC", "buyToken": "WETH", "amount": "5", "chainId": 8453 }
```

- `buyToken`: the symbol `WETH` or its Base address, and nothing else. Native ETH is refused (`invalid_arguments`,
  `field: "buyToken"`), never quietly turned into WETH.
- `amount`: decimal string in sell-token units, 1 to 100.

```jsonc
// out
{
  "ok": true,
  "commitmentId": "c_3f9a…",            // the pick's, 16 bytes hex after c_
  "state": { "c": "hsk1.c.…" },            // sealed: the page cannot read it. Keep it for every later call of this commitment
  "card": {
    "kind": "seller_offers",
    "commitmentId": "c_…",
    "chain": { "id": 8453, "name": "Base" },
    "sell": { "raw": "5000000", "formatted": "5", "token": "USDC", "address": "0x8335…" },
    "buy": { "token": "WETH", "address": "0x4200…0006", "decimals": 18 },
    "blockNumber": "64138020",
    "offers": [                              // the three sellers, by name; no route, no amount, no source
      { "sellerId": "alder", "name": "Alder", "toleranceBps": 10, "promiseHash": "0x…", "status": "chosen" },
      { "sellerId": "birch", "name": "Birch", "toleranceBps": 10, "promiseHash": "0x…", "status": "open" },
      { "sellerId": "cedar", "name": "Cedar", "toleranceBps": 10, "promiseHash": "0x…", "status": "open" }
    ],                                       // status: chosen, open, refunded (earlier sale in this conversation), no_offer (nothing to sell now)
    "choice": { "sellerId": "alder", "name": "Alder", "rule": "block_hash" | "only_one_left",
                "blockHash": "0x…", "index": 0, "of": 3, "reason": "The offers are the same to a buyer …" },
    "past": [ { "sellerId": "birch", "name": "Birch", "commitmentId": "c_…", "blockNumber": "…", "promised": { … },
                "measured": { … } | null, "shortBps": 0 | -10 | null, "promiseKept": true,
                "refundReason": "promise_broken" | "not_best" } ],   // revealed: that sale was paid for and refunded
    "renewed": false,                        // true when the offers are new ones because the old were about to expire
    "demo": { "operator": "DeSpell", "note": "Alder, Birch and Cedar are demo sellers run by DeSpell. …" },
    "seller": { "id": "alder", "name": "Alder" },      // the pick; its source is shown after paying
    "toleranceBps": 10,
    "fee": { "raw": "100000", "formatted": "0.10", "token": "USDC", "paidVia": "HSP" },
    "expiresAt": 1764500000,                // unix seconds; the promise is void after this
    "promiseHash": "0x…",                   // EIP-712 digest of the promise the pick made
    "router": { "address": "0x…", "signature": null, "status": "pending_order" | "verified" | "simulated" },
    "mode": { … }, "badges": [ "Demo sellers run by DeSpell", … ]
  }
}
```

**The buyer's own quotes** (LI.FI, KyberSwap and OpenOcean) are taken at the same moment as the sellers', before block N
is read, and sealed in `c`. They are what the sale is measured against after paying; nothing is quoted then. If they
could not make a comparison (none answered, none gave anything at block N, or fewer than three routes that gave something
in all for some seller), there is no offer, so nobody pays for a sale that cannot be checked.

**Who is picked.** The three offers are the same to a buyer (same tolerance, fee and expiry), so the agent goes by the
hash of block N: `index = BigInt(blockHash) % of`, counted over the sellers that have an offer and were not refunded, in
order of name; `of` is how many there are. Anyone can count it again. Nothing the visitor or the model sends changes it.

**What stays hidden, and how it is bound.** Before the fee is paid, the routes, where they come from, the promised
outputs and the buyer's own quotes are in the sealed `c` only. What is shown, `promiseHash`, is the digest of the promise the seller signs, so what
is revealed after paying is checked against it: nothing can be changed. The hash cannot be guessed by rebuilding a
public route, because every seller route carries a random 32-byte tail in its calldata (routers ignore it; on Base each
source gave exactly the same output with and without). The three sellers are paid to the same router address.

The router signs the promise when it creates the HSP order (`hsp_pay`), so `router.status` is `pending_order` here
and `verified` after `hsp_pay` checked the signature. In simulated mode it is `simulated` and stays unsigned.
The fee is the HSP order total; it is not inside the signed promise (the relay's promise type has no fee field),
and the HSP cart line names the `promiseHash`, which binds the two.

Errors: `unsupported_pair`, `invalid_arguments` (with `field: "buyToken"` for a token that is not WETH),
`amount_out_of_range`, `block_unavailable` (the block or its hash could not be read), `no_vendor_quotes`,
`not_enough_candidates` (the buyer could not check a sale), `commitment_too_large`, `simulation_unavailable`,
`insufficient_balance`, `rate_limited`. A failure never names a vendor: which one answered would
say what a seller sells.

#### The demo sellers

All three are run by DeSpell; they are not a market of independent sellers. Each routes through one source only, sells
the best route of that source it measured, and promises exactly what that route gave at block N, with the same 10 bps
tolerance. Nobody lies and nobody is told to sell badly; how a sale ends is what the same-block check finds.

| Seller | Source |
| --- | --- |
| Alder | LI.FI |
| Birch | OpenOcean |
| Cedar | Uniswap v3 (the better of its three pools) |

The values (tolerance, source and order of names, the pick by block hash) were written down before the distribution
below was looked at, and are not tuned to it. The sellers are told apart in the state that this server signs, not in the
signed promise (the relay's promise type has no seller name; it has the seller's address, which is the same for the three).

**What came out when we measured** (read only, nothing signed, no API key). None of it was used to choose the values.

*Window 1*: 20 rounds of 4 USDC a minute apart, 2026-11-30 21:59 to 22:18 KST, Base blocks 64266109 to 64271812; one round
was lost (the RPC gave no block), so 19. In these rounds the buyer's quotes were the vendors' routes taken at the same
moment as the sellers'. The demo asked for them after paying then; it has taken them with the offers since (below).

| Seller (source) | bps under the best route at block N, median [worst..best] | buy / partial / refund (of 19) |
| --- | --- | --- |
| Alder (LI.FI) | -28 [-33..-25] | 0 / 0 / 19 |
| Birch (OpenOcean) | -13 [-18..-3] | 7 / 12 / 0 |
| Cedar (Uniswap v3) | -7 [-11..-3] | 19 / 0 / 0 |

Counted with the block-hash pick: Alder 6, Birch 7 and Cedar 6 times; 8 buys, 5 partials, 6 refunds.

**It does not stay that way.** Single runs of the demo itself within the next half hour came out differently: at block
64276753 (5 USDC) LI.FI's route was the best of all and Alder's sale a buy, with Uniswap's pool 16 and OpenOcean 25 bps
under it; at block 64276943 Cedar's sale was a refund. LI.FI's quote carries a fixed fee of 0.25% at this size and was
still the best route at times. So these numbers are one pair, small amounts and a few short windows; they rank no vendor,
and no seller always ends one way. More windows, measured with the demo's own functions, are added below as they are run.

Limits:

- The server chooses block N (the head minus two), whose hash exists by then, so whoever runs the server could ask again
  until the hash suits. The code does not, but nothing outside the server proves it. A visitor can also ask again and get
  another block; what the next pick sells is as hidden as the last.
- A sealed `c` is hidden from the visitor and the model, not from the operator, who holds `HSK_STATE_SECRET`.
- The sellers' promises are made at one block by one server, not by independent parties. The same server also takes the
  buyer's quotes, from the same vendors at the same moment. The code that makes a seller's promise is not given them, but
  nothing outside the server proves that, or that the quotes sealed are the ones the vendors gave.

### 2. `hsp_pay`

```jsonc
// in
{ "commitmentId": "c_…" }
// out
{
  "ok": true,
  "card": {
    "kind": "hsp_payment",
    "commitmentId": "c_…",
    // plus the payment state, as in hsp_status: payer, amount, payment, registered, register, pendingLabel, pollingStopped
    "flowId": "…", "orderId": "0x…",       // orderId: the escrow order id (bytes32)
    "price": { "usd": "0.10" },
    "payTo": "0x…",                          // the settlement escrow (HSP pays into it)
    "settlement": { "chainId": 11155111, "network": "…", "token": "0x…", "decimals": 6 },
    "router": { "address": "0x…", "signature": "0x…", "status": "verified" },
    "stage": "created",
    "steps": [
      { "id": "order",    "state": "done" },
      { "id": "prepare",  "state": "todo", "needs": "payer" },
      { "id": "sign",     "state": "todo", "human": true, "what": "EIP-3009 payment authorization from your wallet" },
      { "id": "finalize", "state": "todo" },
      { "id": "submit",   "state": "todo", "human": true, "what": "confirm the amount and recipient again" },
      { "id": "confirm",  "state": "todo" }
    ],
    "actions": { "prepare": "hsp_prepare", "finalize": "hsp_finalize", "submit": "hsp_submit", "status": "hsp_status" },
    "mode": { … }, "badges": [ … ]
  }
}
```

The payment card then drives four card actions itself (not chat tools, the model does not call them), on the same
route `POST /api/hsk/tools/<action>`:

Each answer has the same envelope as the tools: `{ ok: true, card: { kind, ... } }`, or
`{ ok: false, error, message }`. The fields below are inside `card`; every action card (and the `hsp_payment` card)
also carries `simulated` (true unless `HSK_HSP_MODE=relay`), `mode` and `badges`. When `simulated` is true,
`payment-safe` and `registered` describe the simulation, not a real payment.

| Action | Body | `card` |
| --- | --- | --- |
| `hsp_prepare` | `{ commitmentId, flowId, state, payer }` | `{ kind: "hsp_prepare", flowId, payTo, payer, amount: {raw, formatted, token}, amountRaw, quoteExpiresAt, balanceSufficient, typedData, simulated }`. Show `payTo`, `payer`, `amount`; sign `typedData` unchanged, and only if `balanceSufficient` |
| `hsp_finalize` | `{ commitmentId, flowId, state, signature, confirmed: { payTo, payer, amountRaw } }` | `{ kind: "hsp_finalize", flowId, confirm: { payTo, payer, amountRaw } }`: show again before submit |
| `hsp_submit` | `{ commitmentId, flowId, state, confirmed: { payTo, payer, amountRaw } }` | `{ kind: "hsp_status", ...flow, steps, ready }` (same as `hsp_status`) |
| `hsp_status` | `{ commitmentId, flowId, state, refresh? }` | `{ kind: "hsp_status", flowId, orderId, stage, payTo, settlement, payer, amount, payment: { status, attributionVerified, txHash, statusReason } \| null, registered, register: { state, txHash, reason } \| null, pendingLabel, pollingStopped, steps, ready }` |

`ready` is true once the payment is `payment-safe` or later, attributed, and registered with the escrow: from then
on `verdict` works.

**The amount is HSP's.** HSP is given the order's price in USD (`price.usd`) and names the amount in the token itself, so
`amountRaw` can differ from the promise's `fee` (100000). On 2026-12-01 HSP QA asked for 100021, 100021, 100031 and 100021 for four
orders of 0.10 USD; why is not known here, and the next order may be asked for another amount. Up to 1% of the fee either way is taken
(`FEE_SLACK_BPS`, 99000 to 101000; the relay asks the same `totalMatchesPrice`); anything else is `payment_wrong_amount`
before the wallet. From there on it is exactly that amount: the one shown, the `value` signed, the one confirmed at
`hsp_finalize` and at `hsp_submit`, the one that counts as registered, and the one the verdict splits (`seller` + `buyer`).

The payment authorization may last an hour (`PAYMENT_WINDOW_MAX_SEC`; HSP QA's lasts 3599 seconds) and a minute of clock
difference, else it is `payment_wrong_window`. A signature handed to HSP stays usable that long, for that one transfer to
the escrow, also when its quote (5 minutes) is over and the payment is prepared and signed again (`relay/README.md`, "Known
limits").

Each action answers with an updated `state.p`. The flow named must be the one in `state.p` (`unknown_flow`
otherwise): the payment state is the permission to act on the payment, so the chat page keeps it out of the model's
view. The first `hsp_prepare` writes the paying wallet into `state.p`; preparing again (after a quote expired) works
for that wallet only (`payer_mismatch` otherwise).

In simulated mode `typedData` is a `SimulatedHspPayment` message under the domain `DeSpell HSP simulation (no value)`
with no chain and no contract, so the signature cannot move any token anywhere. The fake checks that it recovers to
`payer` and then reports `payment-safe` with `attributionVerified: true` and `txHash: null` (there is no payment
transaction).

Errors: the state errors, `commitment_expired`, `promise_block_stale` (block N is over 900 blocks, 30 minutes, old or not there yet), `router_signature_invalid` (live: the relay's signature does not recover to its
router address), `hsp_unavailable`, `hsp_not_configured`, `quote_expired` (run `hsp_prepare` again), `wrong_stage`,
`payer_mismatch`, `unknown_flow`, and from `hsp_prepare` the `payment_…` codes of an authorization that is not exactly this
order's transfer.

### 3. `verify_best_execution`

Needs the fee of this commitment paid (`p`, confirmed and registered): the comparison shows the sold route, so before
that it answers `payment_not_confirmed`. A comparison signed before the promised output was checked is ignored and measured again.

```jsonc
// in
{ "commitmentId": "c_…" }
// out
{
  "ok": true,
  "card": {
    "kind": "same_block_comparison",
    // What was sealed, now shown: the promise in full. Its hash is the one shown before paying: check it.
    "promiseDoc": { "domain": {…}, "types": {…}, "primaryType": "BestExecutionPromise", "message": {…} },
    "promiseHash": "0x…",
    "seller": { "id": "alder", "name": "Alder", "source": "LI.FI" },
    "route": { "to": "0x…", "routeHash": "0x…" },
    "chain": { "id": 8453, "name": "Base" },
    "blockNumber": "64138020",
    "basis": "WETH received at block N, eth_simulateV1, approve + swap per route",
    "toleranceBps": 10,
    "rows": [
      { "label": "sold", "sold": true, "source": "sold" | "seller" | "buyer", "vendor": "KyberSwap", "name": "KyberSwap",
        "out": { … } | null, "diffBps": 0 | null, "verdict": "best" | "within_tolerance" | "worse" | "reverted",
        "routeHash": "0x…", "gasUsed": 151234 | null, "revert": { "untrusted_text": "…" } }
    ],
    "best": { "label": "buyer_lifi", "routeHash": "0x…", "out": { … } },
    // was the promise kept: the sold route at block N against promisedOut
    "promise": { "promised": { … }, "measured": { … } | null, "shortBps": 0 | -10 | null, "kept": true, "noiseBand": false },
    // was it the best: the sold route against every route at block N
    "sold": { "verdict": "best", "rawVerdict": "within_tolerance", "diffBps": -6, "sellerDiffBps": 0,
              "judgedDiffBps": 0, "freshAllowance": true, "noiseBand": false },
    "tca": { "message": { chainId, blockNumber, routeHash, bestRouteHash, routeOut, bestOut, diffBps }, "structHash": "0x…" },
    "vendorFailures": [ { "vendor": "OpenOcean", "reason": { "untrusted_text": "http_429" } } ],
    "checkedAt": 1764500000,
    "fixedByVerdict": false,             // true once a verdict was made from this comparison (it no longer changes)
    "mode": { … }, "badges": [ … ]
  }
}
```

Rows, all measured at block N from the same address:
- `sold`: the route sold.
- `seller`: the seller's other measured routes (a seller with one route has none), with the same calldata (carried in `c`). The same calldata at the
  same block gives exactly what it gave the seller, so this part of the comparison is deterministic.
- `buyer`: the buyer's own quotes from LI.FI, KyberSwap and OpenOcean, taken with the offers (sealed in `c` since), never
  from a seller's list. A quote that reverted or gave nothing at block N is no row: `vendorFailures` lists it, with the
  vendors that did not answer.

The seller signed two things, and the buyer answers them separately:

- **Was the promise kept?** (`promise`) The sold route's output at block N against the promised output. The same calldata
  at the same block gives exactly what it gave the seller, so an honest promise is kept to the unit. `shortBps` is 0 when
  it gave at least what was promised; `kept` is false when it gave more than 2 bps less, or reverted (`measured: null`).
  **A broken promise is a full refund, however the route ranks.**
- **Was it the best?** (`sold`) The sold route against every route measured at block N, below.

Only routes that gave something count: one that reverted or gave nothing is nothing to compare with.
`diffBps = -ceil((bestOut - out) * 10000 / bestOut)`, so any shortfall is at least -1.

**When the buyer's quotes are taken.** Only a route that could be used at block N may count against a seller. A quote
taken later is built on a later market (it may even be a price signed for that minute) and, run at block N, can give more
or less than what could be used then.

What that did was measured with the quotes taken at the check, as the demo did then (4 USDC; each round checked at the
same block 20 s and 150 s after the offers). "Later quotes favour the buyer" had three criteria, written down
before the first set's results were opened; any one met counts. The second and third sets were judged by the same three.

| | First set | Second set | Third set |
| --- | --- | --- | --- |
| When (KST) | 2026-11-30 22:42 to 23:07 | 2026-11-30 23:57 to 2026-12-01 00:10 | 2026-12-01 09:09 to 09:34 |
| Rounds, Base blocks | 10, 64278752 to 64285676 | 5 of 10 planned, 64301446 to 64304538 | 10 of 10 planned, 64466858 to 64473873 |
| Verdicts at 150 s against 20 s, for the seller: worse / better / same | 2 / 5 / 23 | 4 / 1 / 10 | 1 / 4 / 25 |
| 1. at least two more worse than better | not met | met | not met |
| 2. the best buyer quote's lead over the best seller route grew by a median of at least 3 bps | -2.665, not met | 3.21, met | -1.605, not met |
| 3. a round where that lead grew by at least 10 bps and the best was a buyer quote | 0 rounds, not met | 1 round (64304538), met | 0 rounds, not met |

The second set ended after 5 rounds because the machine's one-minute load (49.94) had passed the limit of 40 set before it
started, not because of its results; the third ran to its end. The second set met all three criteria, the first and the
third none. In the second, at block 64304538, Birch's sale was a buy at 20 s and a refund at 150 s, and Cedar's a buy and
then a partial. The buyer's routes at 150 s were not from the same vendors as at 20 s in one round of each of the first
two sets and in two of the third.

All three sets together are 25 rounds. That they would be put together was decided before the third was measured, but
after the first two had been seen: 7 worse, 10 better and 58 the same (criterion 1 not met), a median of -0.99 bps
(2 not met), one round of 10 bps or more (3 met, by block 64304538 of the second set alone). Criterion 3 counts growth
only, and the more rounds there are the easier it is to meet. Counted after the results were seen, and no criterion: the
lead grew in 8 rounds, shrank in 15 and stayed the same in 2, and in two rounds of the third set it shrank by more than
10 bps (64473064 by 20.06, 64473873 by 22.47).

By the letter of the rule the second set and the 25 rounds together count as favouring the buyer, the latter by one round;
in the verdicts and in the median the 25 rounds did not show it. What they did show is that a check which takes
its quotes when it is run need not answer the same twice: 17 of the 75 sales had another verdict at 150 s than at 20 s
(7 worse for the seller, 10 better). In the second and third sets quotes sealed with the offers were measured too, at
once and again at 150 s: 0 of 45 sales differed (15 and 30), as the same calldata at the same block should.

So the quotes are sealed to make the answer the same whenever the check is run, not because later quotes favour a side.
They are taken with the offers, every check runs the same routes at the same block, and when the buyer pays or checks
changes nothing. Every route sealed could be measured at block N before paying; one the node cannot measure afterwards is
asked for once more, and then there is no comparison (`simulation_unavailable`) rather than a smaller one.

With quotes sealed with the offers, checked at once (buy / partial / refund; few rounds, one pair, as above):

| Seller (source) | Second set (5 rounds) | Third set (10 rounds) |
| --- | --- | --- |
| Alder (LI.FI) | 0 / 0 / 5 | 0 / 1 / 9 |
| Birch (OpenOcean) | 4 / 1 / 0 | 9 / 1 / 0 |
| Cedar (Uniswap v3) | 5 / 0 / 0 | 10 / 0 / 0 |
| The pick | 3 / 0 / 2 | 5 / 1 / 4 |

OpenOcean did not answer the buyer in time in three places of the third set: at block 64469173 for the 20 s check, at
64469947 for the 150 s check, and at 64473873 for the sealed quotes. In the second set it did not at 64303793, for the
sealed quotes.

**The code that was measured** is older than today's. The first set ran the demo's check as it was then; the second and
third ran the functions of the first version that seals the quotes, one and the same for both, and took the 20 s and 150 s
quotes with them. Since that version the rule on which rows count has changed: only routes that gave something at block N
make up the three a comparison needs, a buyer's route that gave nothing is no row, and a broken promise needs no
comparison. The verdict's words were rewritten too. In the saved rows of the three sets one route gave nothing (the buyer's
LI.FI route at 64302991, 150 s), and every sale checked had at least three routes that gave something, one of them the
buyer's, so today's rule changes no verdict above.

A quote and block N are still some seconds apart (vendors answer in a second or so, each from its own view of the chain,
and N is the head minus two once all have answered), and the best of three is taken. The verdict therefore keeps an
allowance, `judgedDiffBps = min(sellerDiffBps, diffBps + 10)`:
- `sellerDiffBps`: the sold route against the best of the seller's own routes, counted in full;
- `diffBps`: against the best of all rows, with a 10 bps freshness allowance (`FRESH_QUOTE_BAND_BPS`). A seller that
  hid a better route still pays for whatever it hid beyond 10 bps.

A judged shortfall of 1 or 2 bps counts as best (`noiseBand: true`). The TCA record and `diffBps` keep what was
measured; `freshAllowance: true` says the allowance changed the outcome.

What the two allowances add up to, for a seller that is best among its own routes but did not list a better one the
buyer found: up to 12 bps better (10 freshness + 2 noise) the sale is still a buy; from 13 bps the seller keeps less
(partial); a refund needs the hidden route to be more than the promised tolerance plus 10 bps better (more than 20 bps
when the tolerance is 10). This is the buyer's rule, chosen so an honest sale is not penalized for quotes a few seconds
apart from block N; it is [for the team to confirm](#for-the-team-to-confirm).

When the promise was kept, the comparison needs at least three routes that gave something, one of them the buyer's own
(`not_enough_candidates` otherwise): the seller's routes alone only show the seller agreeing with itself. Both are checked
before an offer is made, too, and the same routes at the same block give the same again, so after paying only a node that
answers otherwise can get there. Then there is no verdict, and anyone can return the fee to the buyer after the escrow's
deadline; the refusal carries `uncompared` (`promiseDoc`, `promiseHash`, `seller`, `route`, `blockNumber`, `rows` and
`promise`, as in the card), so the page can count it again. A broken promise needs no comparison: it is a refund however many routes there are (one must have given
something, as the record names the best; `no_best_route` from `verdict` otherwise).

Neither rule helps a side that wants it to. The buyer cannot take a route out: its quotes are sealed with the offers and
the server measures them. A seller cannot escape a refund because other routes failed. What a buyer who does not like the
answer can do is what it always could: sign nothing, and be paid back after the deadline.

Errors: the state errors, `payment_missing`, `payment_not_confirmed`, `commitment_expired` (block passed: ask for a new commitment),
`not_enough_candidates`, `block_unavailable`, `simulation_unavailable` (try again: the routes stay the same), `insufficient_balance`.

### 4. `verdict`

```jsonc
// in
{ "commitmentId": "c_…" }
// out
{
  "ok": true,
  "card": {
    "kind": "verdict",
    "verdict": "buy" | "partial" | "refund",
    "sellerShareBps": 10000,             // buy 10000, refund 0, partial 10000 + sold.judgedDiffBps * 200 clamped to 1..9999
    "clamped": false,                    // true when the partial formula fell below 1
    "seller": { "raw": "100000", "formatted": "0.10", "token": "USDC" },
    "buyer":  { "raw": "0", "formatted": "0", "token": "USDC" },
    // what decided the verdict, in words. The words are never signed or recorded.
    "reason": "The sold route was 6 bps short of the best found at block 64138020, inside what is allowed. A quote of the buyer's own …",
    "promiseKept": true,                 // same as comparison.promise.kept; false always means "refund"
    "why": { "promise": "The seller promised at least … the promise was kept.",
             // the difference in the rows first (sold.diffBps), then what counts of it (sold.judgedDiffBps) when that is less:
             // "… 25 bps short of the best found at block N; 15 bps of that count after the allowance, more than the promised 10 bps."
             // A broken promise is a refund however the route ranked, so then only the difference is said.
             "bestExecution": "The sold route was 6 bps short of the best found at block 64138020, inside what is allowed." },
    "comparison": { … },                 // the same_block_comparison card this verdict used
    "signer": "0x…",                     // the payer from hsp_pay; only this address's signature is accepted
    "typedData": { "domain": { "name": "DeSpellBestExecution", "version": "1" }, "types": {…}, "primaryType": "Verdict", "message": {…} },
    "digest": "0x…",
    "mode": { … }, "badges": [ … ]
  }
}
```

The person signs `typedData` with `eth_signTypedData_v4` from `signer`. Without `state.k`, `verdict` compares first
and returns that comparison in `comparison` and `state.k`. The verdict follows from `k` and `p` alone, so the same
state gives the same `digest` on any instance, any number of times.

A refund's swap is open once the refund verdict is made from that comparison: the best other route the check measured.

A card shows `verdict` only if it agrees with the comparison: `promiseKept` false means `refund`; otherwise `sold.verdict`
`best` means `buy`, `within_tolerance` means `partial`, `worse` and `reverted` mean `refund`. A `k` signed before the
promise was checked is refused (`state_invalid`): compare again.

Errors: the state errors (`state_missing` for `p`: run `hsp_pay` and pay first, the verdict names the escrow order),
`payment_not_confirmed`, plus the `verify_best_execution` errors.

### 4b. `next_seller`

```jsonc
// in
{ "commitmentId": "c_…" }               // the page adds state { c, k, p }
// out: the same card as seller_offers, with a new commitmentId, `past` (this sale included), and a new state.c
```

Opens only when this conversation's current sale was paid (`p`, confirmed) and its comparison ends in a refund (the
verdict need not be signed). The seller of that sale goes into `past` and is not picked again here; the rest are ranked by
the same rule and the same block's hash. When less than 120 seconds are left on the promises, or their block is within
60 blocks of being too old to pay for, the sellers still left are asked for new ones at a new block (`renewed: true`). The new commitment has its own `c` and starts without `k`, `p` or
`v`; the refunded one's state stays with the page, so its refund can still be signed.

Errors: the state errors (`state_missing` for `k` or `p`), `payment_not_confirmed`, `seller_not_refunded`,
`no_more_sellers` (all three were refunded: start again with `seller_offers`), plus the `seller_offers` errors.

### 5. `settle_and_record`

```jsonc
// in
{ "commitmentId": "c_…", "verdictSig": "0x…(65 bytes)", "settlementTx": "0x…(optional)" }
// out
{
  "ok": true,
  "card": {
    "kind": "settle_and_record",
    "verdict": "buy" | "partial" | "refund",
    "signer": { "address": "0x…", "verified": true, "kind": "account" | "contract" },
    "settle": { "chain": { "id": 11155111, "name": "…" }, "escrow": "0x…" | null,
                "status": "ready" | "not_deployed" | "unknown" | "simulated",
                "tx": { "to": "0x…", "data": "0x…", "value": "0" } | null },
    "record": { "chain": { "id": 177, "name": "HashKey Chain" }, "escrow": "0x…" | null,
                "status": "ready" | "waiting_settlement" | "not_deployed" | "unknown",
                "settlementNetwork": "…", "settlementTx": "0x…" | null,
                "reason": "…" | null,      // waiting_settlement with a settlementTx: why it does not count (yet)
                "tx": { "to": "0x…", "data": "0x…", "value": "0" } | null },
    "mode": { … }, "badges": [ … ]
  }
}
```

The server checks that `verdictSig` is the verdict buyer's before building anything (`bad_signature` otherwise):
an account's 65-byte signature by recovery, a contract wallet's through ERC-1271 `isValidSignature` on the settlement
chain (HashKey Chain when no settlement RPC is set). Both transactions are for the person's wallet: `settle(verdict, sig)` on the settlement chain (anyone may
send it; only the buyer's signature counts), then `record(verdict, sig, settlementNetwork, settlementTx)` on 177 from
the buyer. `record` needs the settle transaction hash, so call again with `settlementTx` after settle is mined. The
server reads that transaction's receipt from the settlement network and offers `record` only when it succeeded, was sent
to the verdict's escrow, and holds that escrow's `Settled` for the verdict's order, buyer, kind and share; until then
`record.status` is `waiting_settlement`, with a `reason` of ours (the network could not be read, does not show the
transaction yet, shows it failed, or shows another transaction). A contract wallet that reaches the escrow through another
contract settles, but its transaction is not sent to the escrow and so opens no record here. In simulated HSP mode there is no settlement: `settle.status` is `simulated` and `record` uses settlement network
`"HSP QA simulated"` and a zero hash, which the 177 event shows as-is. A contract whose address is not configured or
has no code is `not_deployed`, one that could not be read is `unknown`, and the `tx` of both is null.

### 6. `swap_card`

```jsonc
// in
{ "commitmentId": "c_…", "account": "0x…" }
// out
{
  "ok": true,
  "card": {
    "kind": "swap_card",
    "chain": { "id": 8453, "name": "Base" },
    "account": "0x…",
    "verdict": "buy" | "partial" | "refund",
    "which": "bought" | "best_found",     // buy: the route you bought; partial/refund: the best route the check found
    "route": { "vendor": "…", "name": "…" },
    "sends": { "raw": "5000000", "formatted": "5", "token": "USDC" },
    "receives": { "raw": "…", "formatted": "…", "token": "WETH" } | null,   // from the simulation below
    "minReceives": { … } | null,          // Uniswap v3 routes: the minimum written into the calldata
    "compared": { "block": "…", "out": { … }, "floor": { … } },  // this route at block N, and 98% of it
    "steps": [ { "kind": "approve", "tx": {…}, "spender": "0x…", "amount": "5000000" }, { "kind": "swap", "tx": {…} } ],
    "simulation": { "status": "passed" | "failed", "block": "latest", "reason": { "untrusted_text": "…" } | null },
    "builtAt": 1764500000,
    "mode": { … }, "badges": [ … ]
  }
}
```

The route's calldata is fetched again with `account` as sender and recipient (the comparison's calldata pays the
public simulation address, so it is never reused for a real swap). It must call, and be approved to, that vendor's own
router (LI.FI diamond, KyberSwap MetaAggregationRouterV2, OpenOcean exchange, Uniswap SwapRouter02; `src/vendors.ts`
`VENDOR_CONTRACTS`), as every vendor route in the comparison must. The server simulates exactly `steps` from `account`
at the latest block; `simulation.status` is `passed` only if exactly `sends.raw` USDC leaves `account`, nothing else
leaves, and the WETH arriving at `account` is at least `compared.floor`: 98% of what the same route gave at block N. The card turns its sign button on only when it
is `passed`, the same rule as the `/swap` card, and re-runs the tool right before sending if the quote is older than
30 seconds. The approval covers this swap's amount only.

Errors: the state errors, `account_invalid`, `vendor_unavailable`.

### State

The server keeps nothing between calls (only a five-minute cache of which contracts are deployed). What a call
established goes back to the caller as signed tokens, `hsk1.<slot>.<payload>.<mac>`: the payload is base64url of
raw-deflated JSON, the
mac HMAC-SHA256 under `HSK_STATE_SECRET` (`src/state.ts`). A valid mac means this server issued exactly that, so every
instance of the deployment (same secret) can take the next call, and nothing in it can be forged or moved to another
slot or commitment. The secret moves no money; it only recognizes this server's own state. Without it on Vercel the
tools refuse; on a local machine each process makes up its own.

| Slot | Carries | Lives |
| --- | --- | --- |
| `c` | **sealed** (AES-256-GCM, key derived from the secret, a fresh 96-bit nonce per token, bound to the commitment id): the commitment, the other sellers' promises and routes, the buyer's own quotes, the past sales | until the promise expires, plus a day |
| `k` | one comparison (rows, best, sold verdict, TCA) | as `c` |
| `p` | one payment: flow and escrow order ids, the price in the token's decimals, where it pays, the payer and HSP's amount once prepared, the simulated step | a day |
| `v` | one verdict: the EIP-712 message, its digest, and which `k` and payment it was made from | a day |

What used to rest on server memory, and what holds it now:

- Only commitments this server's seller made are sent to the relay for the router's signature: a `c` without this
  server's mac is refused before anything is called.
- One verdict per comparison and payment: the verdict is computed from `k` and `p` alone, so asking again (on any
  instance, or several at once) gives the same digest. `settle_and_record` checks the signature against the message
  inside `v`, so the verdict signed is always the verdict settled. A comparison asked for again runs the same routes at
  the same block. The buyer can sign any verdict with their own wallet anyway, which is the escrow's trust assumption
  (Contracts). Money moves once because the escrow settles an order once and records an (order, buyer) once.
- The paying wallet is fixed in `p` by the first prepare. Holding `p` is the permission to act on the payment, as the
  pay token was before.
- Live payments are asked about on the relay, whose ledger is the source of truth; the relay refuses a second submit.

Known gap: `hsp_pay` called with `c` but without the `p` from an earlier `hsp_pay` opens another order. No money moves
(that order is never paid), and every later step uses the payment in the `p` the caller holds. Simulated payments get
the same flow id again (it is derived from the commitment).

Size: payloads are deflated (calldata is mostly zero bytes). `c` is at most 40 KB: if the routes' calldata
would make it larger, the sellers' routes that gave the least are left out one at a time, never a sold route, a
seller's best or one of the buyer's, and never so many that a sale could not be compared (`commitment_too_large`, before
paying, if even that does not fit). With real quotes `c` came to 4.6 KB for 1 to 25 USDC and 8.2 KB for 100 (2026-11-30). `k` is up to about 6 KB, `p` and `v` 1 to 2 KB. So
one commitment's whole state is at most about 50 KB; the chat and card-action routes should take request bodies of
at least 128 KB.

### Environment

| Name | Meaning |
| --- | --- |
| `BASE_RPC_URL` | Base mainnet RPC for block N and `eth_simulateV1`. Empty: `https://mainnet.base.org` |
| `HSK_HSP_MODE` | `relay` to use the VM relay. Anything else: simulated HSP |
| `HSK_RELAY_URL`, `HSK_RELAY_SHARED_SECRET` | The VM relay and its bearer secret (server only) |
| `HSK_SETTLEMENT_CHAIN_ID`, `HSK_SETTLEMENT_RPC_URL`, `HSK_SETTLEMENT_ESCROW` | Settlement network escrow (deployed by a person) |
| `HSK_177_RPC_URL`, `HSK_177_ESCROW` | HashKey Chain escrow used for `record` (deployed by a person) |
| `HSK_COMMITMENT_TTL_SECONDS` | Promise lifetime, 300 to 3600, default 1200 (the relay signs a promise only while at least 60 seconds of it remain). Paying and the wait for `payment-safe` count against it, and the check refuses after it: 3600 leaves the most room once HSP is live, if the Base RPC still holds block N then (the fee itself must be ordered within 900 blocks of it) |
| `HSK_ROUTER_ADDRESS` | Public router address the simulated mode names as seller (the relay's router key address). Empty: the zero address |
| `LIFI_API_KEY` | Optional LI.FI API key, sent as `x-lifi-api-key` to raise its keyless rate limit (server only; shared with `cmc/`). One `seller_offers` asks LI.FI twice: for Alder and for the buyer |
| `HSK_STATE_SECRET` | Signs the state handed back (32+ random characters, e.g. `openssl rand -hex 32`; comma separated to rotate, the first signs). Server only, moves no money. Required on Vercel |

## Contracts (`contracts/`)

`BestExecutionEscrow` holds a route fee until the buyer's verdict and pays it out by that verdict: buy (all to the
seller), partial (split by `sellerShareBps`), refund (all to the buyer). One buyer signature (EIP-712, domain
`{name: "DeSpellBestExecution", version: "1"}`) serves both deployments:

| Deployment | Token | What it does |
| --- | --- | --- |
| Settlement network (HSP QA; Ethereum Sepolia by default) | the token HSP's `get_chain_config` names | HSP pays fees in; the relay's registrar opens one order per payment (`register`); `settle(verdict, signature)` pays out. A buyer can also pay directly (`deposit`). |
| HashKey Chain (177) | USDT `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029` | `record(verdict, signature, settlementNetwork, settlementTx)` writes the verdict and its TCA (`Recorded`, `TcaRecorded`) without moving money. |

What the contract trusts and does not:

- It cannot see Base, so it does not judge the comparison; it checks that the order's buyer signed the verdict
  (ECDSA, or ERC-1271 for a contract wallet). If no verdict comes, anyone refunds the buyer after the deadline.
- The verdict names the chain and escrow that split the money; `settle` refuses one naming another deployment.
- The registrar can only open orders against tokens no order holds yet (`unregisteredBalance`); it can never move
  money in an open order. No owner, admin withdrawal, pause, proxy or native coin.
- `record` is open to the verdict's buyer or the registrar only, once per (order id, buyer): the settlement reference
  is not signed, so a stranger cannot record a real signature with a wrong reference first. A zero `settlementTx`
  means there was no settlement transaction (a simulated HSP payment).

Deployed on Ethereum Sepolia (11155111, a test network) on 2026-12-01, source verified, as the settlement escrow:
[`0x39d871ec48E04c7B3bB8D3769745591D17CD7284`](https://eth-sepolia.blockscout.com/address/0x39d871ec48E04c7B3bB8D3769745591D17CD7284)
(token Circle's test USDC, registrar the relay's key).

Deployed on HashKey Chain (177) on 2026-11-30, source verified:
[`0x321dB6a8b9eB320c761a8f801FE4757e60f2484A`](https://hsk.blockscout.com/address/0x321dB6a8b9eB320c761a8f801FE4757e60f2484A)
(token USDT, no registrar: the verdict's buyer records). The same address holds an unrelated contract on Reactive
Lasna (`reactive/` PoolReflex): both were the deploying wallet's first contract, on different chains.

The order and view functions keep the relay's interface (`register`, `orders`, `TOKEN`, `REGISTRAR`,
`unregisteredBalance`), so the relay VM registers HSP payments against this contract unchanged.

```sh
hsk/contracts/scripts/install-deps.sh      # forge-std and OpenZeppelin 5.6.1 at pinned commits
cd hsk/contracts && forge test             # unit, fuzz and invariant tests, plus the vectors shared with the TypeScript side
```

### Deploying (a person does this)

The scripts never hold a key: they use your Foundry keystore (`cast wallet import <name> --interactive`) or a
hardware wallet. `script/DeployBestExecution.s.sol` also signs with `PRIVATE_KEY` when the environment has one, which
is how `reactive/scripts/with-key.mjs` runs it (the key goes to that one process and is scrubbed from its output). Run `--check-only` first; it checks the chain, the token, builds, runs the unit tests and dry-runs
the deploy without sending anything.

```sh
hsk/contracts/scripts/run-deploy-177.sh --check-only
hsk/contracts/scripts/run-deploy-177.sh --account <keystore name> [--registrar <relay registrar>]
hsk/contracts/scripts/run-deploy-settlement.sh --registrar <relay registrar> --check-only
hsk/contracts/scripts/run-deploy-settlement.sh --registrar <relay registrar> --account <keystore name>
```

Then set `HSK_177_ESCROW`, `HSK_SETTLEMENT_ESCROW` (and the relay's escrow setting) to the printed addresses. The
settlement escrow's network and token come from HSP's `get_chain_config`.

## Proof page

`/hsk/proof` lists every transaction of this entry with its explorer link and the status read from its chain; what does
not exist yet says "none yet". A line is added by appending a kind, a chain and a hash to
`app/src/lib/hsk-proof/proof.json`; amounts, verdicts and differences come from the receipt, and a receipt that does
not show what its line claims reads "does not match".

## For the team to confirm

- **The 10 bps freshness allowance** (`FRESH_QUOTE_BAND_BPS`) stays although the buyer's quotes are taken at the same
  moment as the sellers'. With the noise band, a sale measured 12 bps short of the best is still a buy when what beat it is
  a buyer's quote. The reason is that a vendor's quote and block N are still some seconds apart. It decides a lot: in the
  third set above 16 of the 19 buys were 4 to 12 bps short of the best.
- **A fee without a verdict waits.** When the sealed routes cannot be measured after paying, when too few of them give
  something, when the promise runs out before the check, or when the buyer signs nothing, there is no settlement: the fee
  stays in the escrow until its deadline, a day after the payment is registered there (`VERDICT_WINDOW_SEC` in
  `relay/registrar.ts`), and then anyone can return it to the buyer (`refundExpired`). When this was written
  (2026-12-01) three fees had been paid and all three were settled, so none waited.
