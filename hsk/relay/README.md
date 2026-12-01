# hsk/relay — the HSP relay server

HSP QA (HashKey Merchant's agentic payment server) admits callers by IP, and the app runs on Vercel, whose outbound
IP changes. So the HSP calls go through this small server on a fixed-IP machine:

- it is the **only caller of HSP's MCP tools** (`https://mcp-qa.hashkeymerchant.com/`, Streamable HTTP);
- it holds the **router key**: it signs the seller's best-execution promise (EIP-712, `src/promise.ts`) when it
  opens the HSP order, and that key's address is the escrow's seller;
- it holds the **registrar key**: once HSP confirms a payment into the settlement escrow, it opens exactly one escrow
  order for it (`register`).

The app (`src/hsp.ts`, `createRelayHspClient`, `HSK_HSP_MODE=relay`) calls it over HTTPS through a tunnel with a
shared bearer secret and checks everything that comes back against the chain. The rules come from the HSP Seoul
guide (<https://dorahacks.io/hackathon/hskchainseoul/agentic-payment-guide>).

> **Status:** tested end to end against a fake HSP (`fake-hsp.ts`) and an in-memory settlement chain, with the app's
> own relay client on the other side (`test/relay/contract.test.ts`). The connection to HSP QA was checked on
> 2026-12-01 (`server.ts --probe`: the eight tools and `get_chain_config`), and four orders were opened there the same day:
> the first was prepared and not signed, the next three were paid, registered and settled on Ethereum Sepolia (a test network).

| File | What it is |
| --- | --- |
| `server.ts` | The server. `--probe` joins HSP once, prints the eight tools, their input schemas and `get_chain_config`, and ends (no secrets needed) |
| `service.ts` | The payment flow and what it holds to (below) |
| `http.ts`, `auth.ts` | Routes, bearer secret, per-minute limit, 64 KB body cap |
| `mcp-client.ts`, `hsp-tools.ts` | MCP Streamable HTTP client; the eight tools, argument fitting to the live schema, the cart |
| `payment-status.ts`, `registrar.ts` | HSP payment states, the escrow `register` |
| `flow-store.ts`, `ledger-lock.ts` | The ledger on disk; one relay per ledger folder |
| `config.ts`, `deploy/relay.env.example` | Settings (environment only) and their names |
| `deploy/despell-hsk-agent.service`, `deploy/set-env.sh` | systemd unit and the tool that sets one env value without printing it |
| `fake-hsp.ts` | A fake HSP MCP server for tests and local runs. Never run on the server |

## HTTP API

Every request needs `Authorization: Bearer <shared secret>`. Missing or wrong: **401 before anything else, and HSP is
not called** (an unknown path is 401 too). Authenticated calls that reach HSP or the chain past `HSK_RELAY_RATE_PER_MINUTE` a minute (default 60) get 429
with `Retry-After`; status reads (`/v1/health`, `/v1/router`, `GET /v1/orders/…`) have ten times that, since the app's
payment card reads every 3 seconds. Bodies are JSON, at most 64 KB (413). Answers are `{ "ok": true, ... }` or
`{ "ok": false, "error": "<code>", "message": "<our sentence>", "hsp_message": { "untrusted_text": "..." } }`. HSP's own
text (`hsp_message`, `payment.status_reason`) is cut to 200 characters and only ever carried as `untrusted_text`; the app
shows it and never follows it.

| Method and path | Body | What happens |
| --- | --- | --- |
| `GET /v1/health` | | Start time, router and registrar addresses, escrow, whether orders are enabled, HSP connection state |
| `GET /v1/tools` | | HSP `tools/list`: `tools`, `missing`, `all_present` |
| `GET /v1/chain-config` | | `get_chain_config` as sent (`raw`), its rows (`entries`), the escrow token's row (`selected`) |
| `GET /v1/router` | | `router_address` (the seller), `escrow`, `merchant_name`, the promise's EIP-712 shape |
| `POST /v1/orders` | `{ "priceUsd": "0.10", "promise": { chainId, sellToken, buyToken, sellAmount, blockNumber, promisedOut, toleranceBps, expiresAt, routeHash } }` | Router signs the promise → cart (the promise digest in the line label) → `create_order`. 201 `flow` |
| `POST /v1/orders/:flow_id/prepare` | `{ "payer": "0x…" }` | `prepare_payment`. 200 `pay_to`, `payer`, `token_total_raw`, `decimals`, `quote_expires_at`, `eip712` (sign as is), `balance_raw`, `balance_sufficient`, `confirm` |
| `POST /v1/orders/:flow_id/finalize` | `{ "signature": "0x…" (65 bytes), "confirmed": { pay_to, payer, token_total_raw } }` | Signer, balance and quote checked → `finalize_payment`. 200 `confirm` (shown again before submitting) |
| `POST /v1/orders/:flow_id/submit` | `{ "confirmed": { pay_to, payer, token_total_raw } }` | `submit_payment`. 202 `flow`. The relay then queries `query_payment` on its own. A second submit is 409 |
| `GET /v1/orders/:flow_id` | (`?refresh=1`: query HSP now, at most once per 15 s) | `flow` |
| `GET /v1/orders/:flow_id/registration` | | The escrow register: `state` (`pending`, `sent`, `confirmed`, `failed`, `refused`), order id, buyer, amount, transaction |
| `POST /v1/orders/:flow_id/register` | | A person retries a failed register. Only the same pinned arguments are ever sent |

`flow` fields: `flow_id`, `payment_request_id`, `payment_url`, `order_id` (the escrow order id,
`keccak256("despell-hsp-flow:" + flow_id)`), `stage` (`created`, `prepared`, `quote-expired`, `finalized`,
`submitting`, `submitted`, `submit-uncertain`), `pay_to` (the escrow), `chain_id`, `token`, `decimals`, `protocol`,
`price_usd`, `promise` (seller included), `promise_hash`, `promise_signature`, `router_address`, `prepared`, `payment`
(`status`, `attribution_verified`, `tx_hash`, `status_reason`), `pending_label`, `polling_stopped`, `register`.

The app's side of this contract is `src/hsp.ts`: it checks the signed promise field for field against the one it sold,
recovers the router signature, requires `order_id` to follow the rule above, `pay_to`/`chain_id`/`token` to be its own
settlement escrow, chain and token, and the payment authorization to be exactly an EIP-3009 transfer to the escrow, of an
amount within 1% of the route fee (the same `totalMatchesPrice` this server asks) and lasting at most an hour. `test/relay/contract.test.ts` runs the app's client against this server.

The two sides must agree on these settings:

| Relay (server env) | App (Vercel env) |
| --- | --- |
| `HSK_RELAY_SHARED_SECRET` | `HSK_RELAY_SHARED_SECRET` (the same value) |
| the tunnel host | `HSK_RELAY_URL=https://<relay host>` |
| `HSK_ESCROW_ADDRESS` | `HSK_SETTLEMENT_ESCROW` |
| `HSK_SETTLEMENT_RPC_URL` (its chain) | `HSK_SETTLEMENT_RPC_URL`, `HSK_SETTLEMENT_CHAIN_ID` |
| | `HSK_HSP_MODE=relay` |

## What the relay holds to

- The seller (the promise's `seller`, whom the escrow pays) is the router key's address, and the pay-to address is
  the configured escrow. The caller can change neither; a promise that names a seller is refused.
- A promise is signed only while at least 60 seconds of it remain (and for at most a day).
- The network and token are never chosen from memory: of `get_chain_config`'s rows, only the one matching the escrow's
  `TOKEN()` on the RPC's chain is used, and its decimals must equal the token's `decimals()` (none or two rows: no
  order). Before an order, the RPC's chain id and the escrow's `TOKEN()` and `REGISTRAR()` must match the settings.
  No `merchant_authorization` is sent.
- **eip3009 only.** A token that pays by permit2 is refused at the order (409 `protocol_not_supported`): a permit2
  signature names no recipient.
- A `prepare_payment` answer whose signing data is not this order's (chain, token contract, `from`, `to` = escrow,
  value = `token_total_raw`), or whose `token_total_raw` is more than 1% away from the order price in the token's
  units, never reaches the app (502).
- Finalize and submit carry back the three values the person was shown, and they must equal the stored ones. The
  signature is 65 bytes and recovers to the payer; the payer's balance must cover `token_total_raw`.
- An expired quote (the relay's clock past `quote_expires_at`, or HSP's `30043`) needs a new prepare and a new
  signature. An old signature is never sent.
- Prepare, finalize, submit and query run one at a time per flow. Submit writes `submitting` to disk before calling
  HSP and takes no prepare or submit after that. After waiting on HSP, only the changed fields are written over the
  latest record on disk.
- A submit error goes back to `finalized` only when HSP certainly did not act: stopped before sending (tool not
  listed, arguments not fitting the live schema), a call that never left (joining HSP or listing its tools failed
  first, or calls were paused), JSON-RPC `-32602`/`-32601`, or a 403. HSP's `30043` (expired quote) is read only from a
  code field here, never from error text. Anything else (another JSON-RPC error, a tool error, a timeout, a dropped
  connection, 429, 5xx) may have been received: the flow becomes `submit-uncertain`, the signed payment is never sent
  again, and the same payment is queried (it moves to `submitted` once the query shows anything but
  `payment-required`). No new order is opened.
- **An uncertain submit opens again in one case: its signed authorization can never land.** All of these must hold, and
  anything that cannot be read counts as no: HSP, asked now, still says `payment-required`; the relay's clock and the
  settlement chain's latest block are both more than 60 seconds past the signed `validBefore`; at that same block the
  token's `authorizationState(payer, nonce)` is false (neither used nor cancelled); the RPC's chain and the escrow's
  `TOKEN()` and `REGISTRAR()` are still this flow's. Then the flow becomes `quote-expired`, and paying needs a new
  prepare and a new signature. The timer does this, and so does `prepare` itself. The payer is never charged twice.
- The submit answer's status and attribution are not trusted; only `query_payment` decides the register.
- States: `payment-required`, `-submitted`, `-verified`, `-processing`, `-included`, `-timeout` keep querying;
  `payment-failed` stops; `payment-safe` and `payment-finalized` stop once the register is pinned, and are queried on
  while `tx_signature` or `to_pay_address` is empty or attribution is not true; an unknown state is shown as it is and
  queried again.
  After 10 minutes the flow shows `pending_label`. Queries run every 15 seconds for 30 minutes after submitting, every
  minute to 2 hours, every 5 minutes to a day, then stop (`polling_stopped: true`; `?refresh=1` still works).
- **`register` only at `payment-safe` or later with `attribution_verified` exactly true, once.** The payment
  transaction (`payment.tx_signature`) is read from the settlement RPC directly: it must have succeeded and hold exactly
  one token `Transfer(payer → escrow)`, whose value (at most `token_total_raw`) is the order amount. Each payment
  reference (`flow_id`, `payment_request_id`, payment tx hash) is a ledger key; a key another flow holds is refused.
  The register arguments are pinned on disk before sending and a resend uses the same (order id, buyer) pair, which
  the contract opens only once; a reverted resend reads the chain again and counts an earlier landed send as
  confirmed. One register runs per flow at a time, and a status request (`?refresh=1`) is answered without waiting
  for its receipt. A ledger file that cannot be read stops the relay (exit 2) instead of starting empty.
- One relay per ledger folder: a second one exits with code 3 before reading the ledger. The lock rests on the operating
  system's file locks (an exclusive SQLite transaction on `relay.lock.db`), so it ends with the process, however it
  ends: there is no stale lock to remove. The folder must be on a local disk.
- Flows never submitted are dropped from the ledger a day after they were opened. Submitted payments and the payment
  keys of registered ones stay.
- Secrets come from the environment only and are never logged; error text keeps its first line with URLs blanked. A
  key that is not a usable secp256k1 key (zero, or at or above the curve order) stops the start (exit 2), by name.
- HSP is not hammered: after a 403 nothing is sent for 5 minutes; after a failed connection or a timeout, or five 5xx
  or 429 answers in a row, for 30 seconds. Redirects are not followed; the 20-second limit covers the answer body too.

## Running it locally

```bash
cd hsk
node --test "test/relay/*.test.ts"                     # fake HSP + in-memory chain, the app's client on the other side
node relay/fake-hsp.ts --port 3190 &                   # a fake HSP to point a local relay at
export HSK_RELAY_SHARED_SECRET=$(openssl rand -hex 32) HSK_ROUTER_PRIVATE_KEY=0x$(openssl rand -hex 32) \
  HSK_REGISTRAR_PRIVATE_KEY=0x$(openssl rand -hex 32) HSK_MERCHANT_NAME="Local Team" HSK_AGENT_DATA_DIR=$(mktemp -d) \
  HSK_HSP_MCP_URL=http://127.0.0.1:3190/
node relay/server.ts &
curl -s -o /dev/null -w '%{http_code}\n' localhost:3103/v1/tools                         # 401
curl -s -H "Authorization: Bearer $HSK_RELAY_SHARED_SECRET" localhost:3103/v1/tools      # the eight tools
curl -s localhost:3190/__calls                                                            # what the fake HSP received
```

## Checked against HSP QA, and still open

The guide says to read each tool's live input schema. `server.ts --probe` read them on HSP QA on 2026-12-01 (03:43 UTC);
what came back is `test/fixtures/hsp-qa-2026-12-01.json` (names, types, required fields, `additionalProperties`; the chain
config without icon links). `test/relay/live-schema.test.ts` runs a whole payment against it. The relay still fits every
call to the live schema at run time and refuses to send what does not fit (`hsp_tool_error` naming the field).

Checked:

1. The payer field of `prepare_payment` is `payer` (required: `flow_id`, `payer`, `protocol`).
2. `get_chain_config` is `{ networks[], tokens[] }` side by side, each token naming its `chain_id`. The relay joins them on
   it; a token whose `chain_id` no network lists, or more than one does, is dropped (`skipped`). The guide's shape
   (`networks[].tokens[]`) is read too.
3. `query_payment` takes one of `flow_id` and `payment_request_id`, and requires `expected_merchant_name`. The relay sends
   `flow_id`.
4. `finalize_payment` takes `payment_payload` and `payment_mandate_contents` as objects.
5. None of the eight takes an argument its schema does not name. The relay calls six of them; `get_order` and
   `estimate_fee` are listed and not called.

And by the first three orders (2026-12-01; `HSP_QA_PREPARE` in `fake-hsp.ts` answers `prepare_payment` as HSP QA did for the
first two):

6. `create_order` took the cart with the network's `name` (`sepolia`), and the signing data that came back is for chain
   11155111 and the escrow's token.
7. `prepare_payment` answers under the names the relay reads (`eip712`, `token_total_raw`, `quote_expires_at`, `cart_hash`,
   the two payment objects). The domain's chain id is 0x text (`0xaa36a7`), the message's numbers are decimal text,
   `validAfter` is 0, and `validBefore` was 3599 seconds after the prepare.
8. `token_total_raw` was 100021, 100021 and 100031 for a price of 0.10 USD, and 100021 for the fourth order: HSP turns USD into token units itself. Why it was
   not 100000 is not known here (a rate, or a fee), and the next order may get another amount. The relay and the app take up
   to 1% either way.
9. `finalize_payment` and `submit_payment` took what the relay sent, and `query_payment`'s answer was read in the guide's
   shape: `payment-submitted`, then `payment-included` with the transaction, then `payment-safe`, with
   `attribution_verified` true from the first.
10. The first paid order's [payment transaction](https://sepolia.etherscan.io/tx/0xb3d6725c41dfe90f76fb91686ea50e44d3a864da0f1a43ce2f85cdf834e33214)
    is one `Transfer` from the payer to the escrow, of exactly `token_total_raw`, with the token's `AuthorizationUsed` of
    the signed nonce beside it. An address that is neither the payer's nor ours called the token directly and paid the
    gas; nothing passed through another account. The second and the third were of the same shape
    ([payment](https://sepolia.etherscan.io/tx/0x3d59700e4bc77dc47067e20e1becfae0564045bf7e2f19e8aa70e46347bade26), [payment](https://sepolia.etherscan.io/tx/0x9b29a049fd7e51dc82e4eb5490a25e73e2e4ed284cba1092e262faa00e92a087)).
11. The first was mined 9 seconds after the submit, and `payment-safe` came 190 seconds after the submit, long before the
    network's own `safe` block reached it. The [register](https://sepolia.etherscan.io/tx/0x5a7c6bd92949337870d6eccfafaa803c4a7ad90478c9804c84a5e8e7b999f09f)
    was confirmed 18 seconds later.

That is three payments. Still open:

1. What other answers look like: `payment-failed` and its reason, an uncertain submit, a quote that HSP itself calls expired
   (`30043`), `payment-finalized`.
2. What is inside `payment_mandate_json`. The relay hands `finalize_payment`'s to `submit_payment` unchanged and reads
   nothing in it.
3. Why the amount is not the price one to one, and how long `payment-safe` takes in general.

## Deploying on a fixed-IP server

**Ingress.** The server keeps its firewall as it is (SSH only) and reaches the outside through an existing,
remotely managed cloudflared tunnel. No port is opened: one more public hostname on that tunnel points at
`http://127.0.0.1:3103`. Cloudflare ends TLS; the relay binds to 127.0.0.1 only.

- A remotely managed tunnel (`cloudflared tunnel run --token…`) takes hostnames from the Cloudflare dashboard or API,
  not from a `config.yml` on the server.
- **A tunnel configuration PUT replaces the whole ingress list.** A deploy script for another service on the same
  tunnel that PUTs only its own hostname removes the relay's. Check the relay host after such deploys, or have that
  script keep it.
- Without Cloudflare Access on the relay host, the bearer secret alone keeps outsiders out.

**A person's part:**

| # | What | Blocks |
| --- | --- | --- |
| A | Ask HSP QA to allow the server's fixed outbound IP, and confirm it. Before that, not even `--probe` | real HSP calls |
| B | Make and set the values: shared secret (server env and Vercel env), router key, registrar key, `HSK_MERCHANT_NAME` = the hackathon team name exactly (set-env tool below) | the relay starting |
| C | Deploy the settlement escrow with the registrar key's address (`hsk/contracts`, "Deploying"), set its address and the settlement RPC, give the registrar gas on that network | orders, register |
| D | Pick the tunnel hostname, add it, decide on Cloudflare Access | the app reaching the relay |
| E | Vercel env: `HSK_HSP_MODE=relay`, `HSK_RELAY_URL`, `HSK_RELAY_SHARED_SECRET`, `HSK_SETTLEMENT_*` (table above) | live mode in the app |

**Commands** (on the server unless marked):

```bash
# 1) Its own user and folders
sudo useradd --system --home /opt/despell-hsk-agent --shell /usr/sbin/nologin despell-hsk
sudo mkdir -p /opt/despell-hsk-agent/app /etc/despell-hsk-agent

# 2) The code at a merged commit, from an admin machine's checkout of this repository (no repository access on the
#    server). Then only the hsk package's runtime dependency (viem) is installed.
#    admin:  git fetch origin && git archive origin/main | ssh <server> 'sudo tar -x --no-same-owner -C /opt/despell-hsk-agent/app'
#    admin:  echo "$(git rev-parse --short origin/main) origin/main" | ssh <server> 'sudo tee /opt/despell-hsk-agent/REVISION'
cd /opt/despell-hsk-agent/app && sudo env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 corepack pnpm install --frozen-lockfile --prod --ignore-scripts --filter @despell-lab/hsk
sudo chown -R root:root /opt/despell-hsk-agent/app            # the service user cannot change the code
node --version                                                # 24.x, at the unit's ExecStart path

# 3) The env file (root, 600; never overwritten once it exists) and the set-env tool
[ -e /etc/despell-hsk-agent/agent.env ] || sudo install -m 600 -o root -g root hsk/relay/deploy/relay.env.example /etc/despell-hsk-agent/agent.env
sudo install -m 755 -o root -g root hsk/relay/deploy/set-env.sh /usr/local/sbin/despell-hsk-set-env
#    Set a value from the admin machine (clipboard; nothing on screen or in shell history):
#      pbpaste | ssh <server> 'sudo despell-hsk-set-env <NAME>'
#    Before HSP allows the IP, point the relay at a closed local port so even its start does not call HSP:
#      printf 'http://127.0.0.1:9/' | ssh <server> 'sudo despell-hsk-set-env HSK_HSP_MCP_URL'
#    After the allowlist, remove that line and restart:
#      sudo sed -i '/^HSK_HSP_MCP_URL=/d' /etc/despell-hsk-agent/agent.env && sudo systemctl restart despell-hsk-agent

# 4) Once, after the allowlist: the eight tools, their schemas, get_chain_config (no secrets needed)
sudo -u despell-hsk node --disable-warning=ExperimentalWarning hsk/relay/server.ts --probe

# 5) The unit
sudo install -m 644 hsk/relay/deploy/despell-hsk-agent.service /etc/systemd/system/despell-hsk-agent.service
sudo systemctl daemon-reload
sudo systemctl enable --now despell-hsk-agent                 # stops with exit 2 while a required value is empty; restart after setting it
journalctl --unit=despell-hsk-agent --lines=20 --no-pager     # "listening"; before the allowlist "hsp_unavailable_at_start",
                                                              # after it "hsp_tools" count 8; with the escrow set "escrow_check" ok

# 6) The tunnel hostname (dashboard: Networking > Tunnels > the tunnel > Routes > Add route > Published application,
#    Service URL http://127.0.0.1:3103). With the API: read the configuration first and PUT it back with one ingress
#    line added before the final catch-all ({"service":"http_status:404"}), then a proxied CNAME to <tunnel id>.cfargotunnel.com.
#    The API token is a person's and stays off the server.
```

**Replacing an earlier install at the same paths** (the env names and the ledger format are the same, so the env
file and `/var/lib/despell-hsk-agent` stay):

```bash
sudo systemctl stop despell-hsk-agent
sudo mv /opt/despell-hsk-agent/app /opt/despell-hsk-agent/app.previous && sudo mkdir /opt/despell-hsk-agent/app
# then steps 2), 3) (the set-env tool only; the env file stays) and 5)
```

**Checks after deploying, after a restart and after a reboot:**

```bash
sudo systemctl restart despell-hsk-agent && systemctl status despell-hsk-agent --no-pager   # active (running)
systemctl status cloudflared --no-pager                                                     # still active, other services too
sudo ufw status                                                                             # unchanged
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3103/v1/tools                     # 401 (no header), on the server
curl -s -o /dev/null -w '%{http_code}\n' https://<relay host>/v1/tools                      # 401 through the tunnel
curl -s -H "Authorization: Bearer <shared secret>" https://<relay host>/v1/tools             # the eight tools (after the allowlist)
sudo reboot                                                                                 # only with permission
systemctl is-enabled despell-hsk-agent && systemctl status despell-hsk-agent --no-pager     # up on its own
```

The ledger is `/var/lib/despell-hsk-agent/flows.json` (systemd `StateDirectory`). It carries submitted payments across
restarts and reboots and keeps a registered payment from registering again. **Never delete it.** `relay.lock.db` beside
it is only the lock, and SQLite may leave a small `relay.lock.db-journal` next to it after a kill (it is cleaned up by
itself at the next start); neither holds anything and neither needs care. If the unit fails with exit code 3, another relay is running on the
folder (`pgrep -fl relay/server.ts`): stop that one.

## Known limits

- `payment-safe` is half of final; the status table allows `payment-failed` after it. An order registered at
  `payment-safe` would then lock more than the escrow holds (settlement test network reorgs are rare). The register
  happens at `payment-safe`, as the flow requires.
- permit2 tokens are not taken. If HSP QA offers only permit2, orders are 409 and a person decides.
- An uncertain submit stays closed until its signed `validBefore` passes (about an hour at HSP QA, while a quote lasts 5
  minutes by the guide), because until then HSP might still send it. The app's payment card says to check again later.
- Reopening a lost submit reads the settlement chain at its latest block (plus the minute's margin). A reorganization
  deeper than that margin could undo the read; on the test networks HSP QA settles on this is rare. Reading at the `safe`
  block would remove the doubt but would keep a lost payment waiting several minutes longer.
- **Two signatures can be usable at once.** From `finalize` on, HSP holds the signature, and it can be used until its
  `validBefore` (about an hour). If the quote (5 minutes) ends before the payment is submitted, the relay lets it be prepared
  and signed again, while the first signature still lives. The first one was not submitted, or HSP refused it as expired
  (`30043`); that HSP does not send it all the same is relied on, not enforced here. Either can only pay the escrow, within
  1% of the fee. Someone who finalized and could not submit in time is safer not to prepare again until that `validBefore`
  has passed, and then only if the token's `authorizationState(payer, nonce)` is still false.
- The payment transaction is bound to the flow by HSP's `tx_signature`, the single payer-to-escrow `Transfer` in it, and
  the ledger's keys. It is not matched to the signed authorization too, although the first payment's receipt shows that it
  could be (the token's `AuthorizationUsed(payer, nonce)` beside the `Transfer`).
- A payment that reaches no stop state within a day is no longer queried on its own (`polling_stopped`); a refresh
  still queries it.
- Cloudflare bot protection or WAF rules may block the app's server-to-server calls; an exception for the relay host
  is a person's call.
- The rate limit and HSP pauses live in one process's memory (one server).
- A leaked registrar key puts the escrow's unregistered balance at risk (`hsk/contracts`); confirmed payments are
  registered right away to keep that balance small.
