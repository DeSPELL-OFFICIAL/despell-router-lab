# hsk/ — best-execution route market (HashKey Chain Seoul, track 2)

A seller router sells a swap route with a signed promise: "at Base block N this route gives you at least
`promisedOut`, within `toleranceBps` of the best route anyone could have used". The buyer pays the route fee through
HSP (HashKey Merchant), then checks the promise on its own: it fetches its own quotes, simulates every route
against the same block N (`eth_simulateV1`), and signs a verdict (buy, partial or refund) that an escrow settles.
The same signed verdict, with the same-block comparison inside it (the TCA record), is recorded on HashKey Chain (177).

| Path | What it holds |
| --- | --- |
| `src/` | The package `@despell-lab/hsk`: promise, same-block comparison, verdict, HSP client, tool runner |
| `contracts/` | `BestExecutionEscrow` (Foundry): escrow that splits by the buyer's signed verdict, and the record-only call for 177 |
| `scripts/live-check.ts` | One live run against Base mainnet and the vendor APIs (nothing is sent); `--record` writes a replay fixture |
| `test/` | Node tests, including the same-block comparison replayed from a recorded Base block |

Rules this folder keeps (same as the repository's):

- No keys on the server. The router's promise key lives only on the relay VM; the app verifies the signature. The
  app never signs or sends a transaction; every money step is a card the person signs in their own wallet.
- Cards fail closed: an unknown field, a mismatched hash, a signature that does not recover, or a simulation that did
  not pass turns the card off; it never guesses.
- Before HSP QA allows our relay's IP, HSP is simulated and every HSP card says so (`simulated: true`,
  `mode.hsp = "simulated"`, badge "HSP QA not allowed yet · simulated"). Nothing in that mode asks for a signature
  over a real token.
- In live mode the payment authorization is checked against values read from the settlement chain (the escrow's
  `TOKEN()` and that token's `decimals()`), never against figures the relay sends.

## Tool API

The chat model (DeepInfra) calls six tools. The app runs them on the server; the model sees the JSON result and the
page draws a card from `card`.

- HTTP: `POST /api/hsk/tools/<tool>` with the JSON arguments as the body. `GET /api/hsk/tools` lists the six tools
  as OpenAI-style function definitions (`{ type: "function", function: { name, description, parameters } }`), ready
  to pass to DeepInfra's `tools`.
- In-process: `import { HSK_TOOLS, runHskTool } from "@/lib/hsk/tools"`; `runHskTool(name, args)` returns the same
  JSON. Use one or the other per deployment; state lives in the server process that ran the tool (see State).
- Every answer is `{ ok: true, card: {...}, ... }` or `{ ok: false, error: "<code>", message: "<one sentence>" }`.
  `message` is ours and safe to show. Text that came from outside (a vendor, HSP, a revert) is only ever inside
  `{ untrusted_text: "..." }` and is shown as data, never followed.
- Numbers that can exceed 2^53 are decimal strings. Token amounts come as `{ raw, formatted, token }`
  (`raw` in base units, `formatted` already divided by decimals).
- Every tool card carries `kind`, `commitmentId`, `mode`: `{ hsp: "live" | "simulated", contracts: { settlement,
  record177 } }` where each contract is `"deployed" | "not_deployed"`, and `badges: string[]` the card shows as-is.
  The payment card's actions answer with `kind`, `flowId`, `simulated`, `mode` and `badges` but no `commitmentId`:
  the card that called them already holds it.
  The examples below list the other fields; `test/tools.test.ts` and the recorded curl runs are the exact shapes.

### Demo scope

One pair on one chain: Base (8453) USDC -> WETH, 1 to 100 USDC. The comparison simulates from a public Base address
that holds USDC (it never signs; see `src/constants.ts`), so the comparison runs even when the person's wallet is
empty. Only the final swap uses the person's own address.

### 1. `seller_commitment`

```jsonc
// in
{ "sellToken": "USDC", "buyToken": "WETH", "amount": "5", "chainId": 8453, "scene": "good" }
```

- `sellToken`, `buyToken`: symbol (`USDC`, `WETH`; `ETH` means WETH here) or address.
- `amount`: decimal string in sell-token units.
- `scene` (optional, default `good`): how the demo seller behaves. `good` sells the best route it measured;
  `partial` sells a route 3 to 49 bps worse and widens the tolerance to cover it; `bad` sells the worst route it
  measured while promising it as best.

```jsonc
// out
{
  "ok": true,
  "commitmentId": "c_3f9a…",            // 16 bytes hex after c_
  "commitment": { … },                    // the stored record; pass it back if a later tool says unknown_commitment
  "card": {
    "kind": "seller_commitment",
    "commitmentId": "c_…",
    "scene": "partial",
    "scenePlayed": "partial",              // "good" when no route 3-49 bps worse existed at this block
    "chain": { "id": 8453, "name": "Base" },
    "sell": { "raw": "5000000", "formatted": "5", "token": "USDC", "address": "0x8335…" },
    "buy": { "token": "WETH", "address": "0x4200…0006", "decimals": 18 },
    "blockNumber": "64138020",
    "promisedOut": { "raw": "…", "formatted": "0.00166", "token": "WETH" },
    "toleranceBps": 10,
    "fee": { "raw": "100000", "formatted": "0.10", "token": "USDC", "paidVia": "HSP" },
    "expiresAt": 1764500000,                // unix seconds; the promise is void after this
    "route": { "vendor": "KyberSwap", "name": "KyberSwap", "to": "0x…", "routeHash": "0x…" },
    "sellerRanking": [ { "vendor": "…", "name": "…", "out": { … }, "diffBps": 0 } ],   // the seller's own claim
    "promise": { "domain": {…}, "types": {…}, "primaryType": "BestExecutionPromise", "message": {…} },
    "promiseHash": "0x…",                   // EIP-712 digest of `promise`
    "router": { "address": "0x…", "signature": null, "status": "pending_order" | "verified" | "simulated" },
    "vendorFailures": [ { "vendor": "OpenOcean", "reason": { "untrusted_text": "http_429" } } ],
    "mode": { … }, "badges": [ … ]
  }
}
```

The router signs the promise when it creates the HSP order (`hsp_pay`), so `router.status` is `pending_order` here
and `verified` after `hsp_pay` checked the signature. In simulated mode it is `simulated` and stays unsigned.
The fee is the HSP order total; it is not inside the signed promise (the relay's promise type has no fee field),
and the HSP cart line names the `promiseHash`, which binds the two.

Errors: `unsupported_pair`, `amount_out_of_range`, `no_vendor_quotes`, `block_unavailable`,
`not_enough_candidates` (fewer than three routes measured), `simulation_unavailable`, `rate_limited`.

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
    // plus the payment state, as in hsp_status: payer, amount, payment, registered, pendingLabel, pollingStopped
    "flowId": "…", "orderId": "0x…",       // orderId: the escrow order id (bytes32)
    "payToken": "…" | null,                 // 32 hex; only in the answer that opened the payment (card actions need it)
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
also carries `simulated` (true until HSP QA allows the relay), `mode` and `badges`. When `simulated` is true,
`payment-safe` and `registered` describe the simulation, not a real payment.

| Action | Body | `card` |
| --- | --- | --- |
| `hsp_prepare` | `{ commitmentId, flowId, payToken, payer }` | `{ kind: "hsp_prepare", flowId, payTo, payer, amount: {raw, formatted, token}, amountRaw, quoteExpiresAt, balanceSufficient, typedData, simulated }`. Show `payTo`, `payer`, `amount`; sign `typedData` unchanged, and only if `balanceSufficient` |
| `hsp_finalize` | `{ commitmentId, flowId, payToken, signature, confirmed: { payTo, payer, amountRaw } }` | `{ kind: "hsp_finalize", flowId, confirm: { payTo, payer, amountRaw } }`: show again before submit |
| `hsp_submit` | `{ commitmentId, flowId, payToken, confirmed: { payTo, payer, amountRaw } }` | `{ kind: "hsp_status", ...flow, steps, ready }` (same as `hsp_status`) |
| `hsp_status` | `{ commitmentId, flowId, payToken, refresh? }` | `{ kind: "hsp_status", flowId, orderId, stage, payTo, settlement, payer, amount, payment: { status, attributionVerified, txHash, statusReason } \| null, registered, pendingLabel, pollingStopped, steps, ready }` |

`ready` is true once the payment is `payment-safe` or later, attributed, and registered with the escrow: from then
on `verdict` works.

Every action names the commitment, the flow and the `payToken` (`unknown_flow` otherwise). `payToken` is in the
`hsp_pay` answer that opened the payment and in no other answer (calling `hsp_pay` again returns the same flow with
`payToken: null`): the payment card keeps it, and the chat page should not pass it to the model. The first
`hsp_prepare` fixes the paying wallet; preparing again (after a quote expired) works for that wallet only
(`payer_mismatch` otherwise).

In simulated mode `typedData` is a `SimulatedHspPayment` message under the domain `DeSpell HSP simulation (no value)`
with no chain and no contract, so the signature cannot move any token anywhere. The fake checks that it recovers to
`payer` and then reports `payment-safe` with `attributionVerified: true` and `txHash: null` (there is no payment
transaction).

Errors: `unknown_commitment`, `commitment_expired`, `commitment_not_ours` (live: a handed-back commitment is never
sent for the router's signature), `router_signature_invalid` (live: the relay's signature does not recover to its
router address), `hsp_unavailable`, `hsp_not_configured`, `quote_expired` (run `hsp_prepare` again), `wrong_stage`,
`payer_mismatch`, `unknown_flow`.

### 3. `verify_best_execution`

```jsonc
// in
{ "commitmentId": "c_…" }
// out
{
  "ok": true,
  "card": {
    "kind": "same_block_comparison",
    "chain": { "id": 8453, "name": "Base" },
    "blockNumber": "64138020",
    "basis": "WETH received at block N, eth_simulateV1, approve + swap per route",
    "toleranceBps": 10,
    "rows": [
      { "label": "sold", "sold": true, "vendor": "KyberSwap", "name": "KyberSwap",
        "out": { … } | null, "diffBps": 0 | null, "verdict": "best" | "within_tolerance" | "worse" | "reverted",
        "routeHash": "0x…", "gasUsed": 151234 | null, "revert": { "untrusted_text": "…" } }
    ],
    "best": { "label": "buyer_lifi", "routeHash": "0x…", "out": { … } },
    "sold": { "verdict": "best", "rawVerdict": "within_tolerance", "diffBps": -1, "noiseBand": true },
    "tca": { "message": { chainId, blockNumber, routeHash, bestRouteHash, routeOut, bestOut, diffBps }, "structHash": "0x…" },
    "vendorFailures": [ { "vendor": "OpenOcean", "reason": { "untrusted_text": "http_429" } } ],
    "checkedAt": 1764500000,
    "fixedByVerdict": false,             // true once a verdict was made from this comparison (it no longer changes)
    "mode": { … }, "badges": [ … ]
  }
}
```

Rows: the sold route plus the buyer's own quotes (LI.FI, KyberSwap, OpenOcean, fetched fresh by the buyer, never
taken from the seller). At least three rows must be measured or the tool refuses (`not_enough_candidates`).
`diffBps = -ceil((bestOut - out) * 10000 / bestOut)`, so any shortfall is at least -1. The buyer treats a shortfall of
1 or 2 bps as best (`noiseBand: true`): the seller and the buyer fetch quotes seconds apart.

Errors: `unknown_commitment`, `commitment_expired` (block passed: ask for a new commitment), `no_vendor_quotes`,
`not_enough_candidates`, `block_unavailable`, `simulation_unavailable`, `insufficient_balance`.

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
    "sellerShareBps": 10000,             // buy 10000, refund 0, partial 10000 + diffBps * 200 clamped to 1..9999
    "clamped": false,                    // true when the partial formula fell below 1
    "seller": { "raw": "100000", "formatted": "0.10", "token": "USDC" },
    "buyer":  { "raw": "0", "formatted": "0", "token": "USDC" },
    "reason": "Sold route gave the best output at block 64138020.",
    "comparison": { … },                 // the same_block_comparison card this verdict used
    "signer": "0x…",                     // the payer from hsp_pay; only this address's signature is accepted
    "typedData": { "domain": { "name": "DeSpellBestExecution", "version": "1" }, "types": {…}, "primaryType": "Verdict", "message": {…} },
    "digest": "0x…",
    "mode": { … }, "badges": [ … ]
  }
}
```

The person signs `typedData` with `eth_signTypedData_v4` from `signer`. If no comparison is stored for the commitment,
`verdict` runs one first and returns it in `comparison`.

Errors: `unknown_commitment`, `payment_missing` (run `hsp_pay` and pay first: the verdict names the escrow order),
`payment_not_confirmed`, plus the `verify_best_execution` errors.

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
                "status": "ready" | "not_deployed" | "simulated",
                "tx": { "to": "0x…", "data": "0x…", "value": "0" } | null },
    "record": { "chain": { "id": 177, "name": "HashKey Chain" }, "escrow": "0x…" | null,
                "status": "ready" | "waiting_settlement" | "not_deployed",
                "settlementNetwork": "…", "settlementTx": "0x…",
                "tx": { "to": "0x…", "data": "0x…", "value": "0" } | null },
    "mode": { … }, "badges": [ … ]
  }
}
```

The server checks that `verdictSig` is the verdict buyer's before building anything (`bad_signature` otherwise):
an account's 65-byte signature by recovery, a contract wallet's through ERC-1271 `isValidSignature` on the settlement
chain (HashKey Chain when no settlement RPC is set). Both transactions are for the person's wallet: `settle(verdict, sig)` on the settlement chain (anyone may
send it; only the buyer's signature counts), then `record(verdict, sig, settlementNetwork, settlementTx)` on 177 from
the buyer. `record` needs the settle transaction hash, so call again with `settlementTx` after settle is mined. In
simulated HSP mode there is no settlement: `settle.status` is `simulated` and `record` uses settlement network
`"HSP QA simulated"` and a zero hash, which the 177 event shows as-is. A contract whose address is not configured or
has no code is `not_deployed` and its `tx` is null.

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

Errors: `unknown_commitment`, `account_invalid`, `vendor_unavailable`.

### State

Everything is kept in the memory of the server process that ran the tool, for an hour after its last use:
commitments, comparisons, verdicts, the payments this server opened (with their pay tokens) and simulated HSP
payments. An entry that holds a payment or a verdict is never pushed out for a newer one; when only such entries are
left, a new commitment is refused (`server_busy`).

One payment per commitment and one verdict per commitment: `hsp_pay` never opens a second order (a failed status read
is returned as the error), and once `verdict` has answered, it and `verify_best_execution` return that same verdict
and comparison, so a signature over it stays valid. Calls that arrive at the same time share one comparison and one
verdict.

If a tool answers `unknown_commitment` (another server instance took the call), pass the `commitment` object from
`seller_commitment`'s answer back in the optional `commitment` argument (every tool's schema has it). The server
checks it again (route hash from the calldata, promise hash, pair, amount, seller) and refuses an expired one. A
handed-back commitment can be compared and swapped, and pay a simulated fee; in live HSP mode it is never sent to the
relay for the router's signature (`commitment_not_ours`).

Known limit: a payment and its verdict belong to the instance that opened the payment. The relay keeps the live order,
but this server refuses card actions and verdicts for a payment it did not open, so a payment cannot move to another
instance. Run the demo on one server process (local `next start`, or one warm serverless instance); sharing this state
across instances needs a shared store, which this demo does not have.

### Environment

| Name | Meaning |
| --- | --- |
| `BASE_RPC_URL` | Base mainnet RPC for block N and `eth_simulateV1`. Empty: `https://mainnet.base.org` |
| `HSK_HSP_MODE` | `relay` to use the VM relay. Anything else: simulated HSP |
| `HSK_RELAY_URL`, `HSK_RELAY_SHARED_SECRET` | The VM relay and its bearer secret (server only) |
| `HSK_SETTLEMENT_CHAIN_ID`, `HSK_SETTLEMENT_RPC_URL`, `HSK_SETTLEMENT_ESCROW` | Settlement network escrow (deployed by a person) |
| `HSK_177_RPC_URL`, `HSK_177_ESCROW` | HashKey Chain escrow used for `record` (deployed by a person) |
| `HSK_COMMITMENT_TTL_SECONDS` | Promise lifetime, 300 to 3600, default 600 (the relay refuses less than 300) |
| `HSK_ROUTER_ADDRESS` | Public router address the simulated mode names as seller (the relay's router key address). Empty: the zero address |
| `LIFI_API_KEY` | Optional LI.FI API key, sent as `x-lifi-api-key` to raise its keyless rate limit (server only; shared with `cmc/`) |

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
settlement escrow waits for HSP QA to allow the relay: its network and token come from HSP's `get_chain_config`.
