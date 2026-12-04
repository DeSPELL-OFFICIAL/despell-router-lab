# Reactive platform: contract interface

The platform version of the router's on-chain reflex. Anyone opens an ETH/USDC pool on one Uniswap v4 hook and
changes its fee. Reactive Network sees every change and, about a second later, marks the pool on PoolGuard. GuardedSwap
refuses a marked pool in the same transaction as the swap. A pool reopens when it passes a test on chain that anyone
can run.

This file is the contract the app builds on. Every change to it is announced with the commit that makes it.
Values marked *default* are settled by default and confirmed after the testnet run. The ABIs are in [`platform/abi/`](platform/abi) (exported from the build by
[`platform/export-abi.mjs`](platform/export-abi.mjs)) and are exported by the package as
`@despell-lab/reactive/platform/abi/<Contract>.json`.

The first version (one owner, one test pool: `src/DynamicFeeHook.sol`, `reflex/src/PoolReflex.sol`,
`reflex/src/PoolGuard.sol`) stays deployed and recorded as it is. This version is new contracts at new addresses.

## Contracts

| Contract | Chain | Source | What it does |
| --- | --- | --- | --- |
| `OpenFeeHook` | Base Sepolia | [`src/platform/OpenFeeHook.sol`](src/platform/OpenFeeHook.sol) | Opens pools, owns the pool list, changes fees, emits one numbered `FeeUpdated` per fee |
| `PoolGuardV2` | Base Sepolia | [`reflex/src/platform/PoolGuardV2.sol`](reflex/src/platform/PoolGuardV2.sol), rules in [`src/platform/PoolMarks.sol`](src/platform/PoolMarks.sol) | The public marks; written by Reactive's callbacks, cleared by the tester |
| `PoolTester` | Base Sepolia | [`src/platform/PoolTester.sol`](src/platform/PoolTester.sol) | The reopen test; anyone runs it |
| `GuardedSwap` | Base Sepolia | [`src/platform/GuardedSwap.sol`](src/platform/GuardedSwap.sol) | Exact-input ETH/USDC swaps that revert on a marked pool |
| `WatchTank` | Base Sepolia | [`src/platform/WatchTank.sol`](src/platform/WatchTank.sol) | Turns the watch fees into callback reserves and lREACT |
| `PoolReflexV2` | Reactive Lasna | [`reflex/src/platform/PoolReflexV2.sol`](reflex/src/platform/PoolReflexV2.sol) | Subscribes to the hook's `FeeUpdated` and requests the mark |

Addresses: in [`deployments/platform-base-sepolia.json`](deployments/platform-base-sepolia.json) (deployed
2026-12-02 from commit `031e6d3`), with the deployment transactions, the settings read back from the chains, the wiring
checks and the first visit (see [Records](#records)).

Uniswap's own contracts the app calls directly (Base Sepolia, [deployments](https://docs.uniswap.org/contracts/v4/deployments)):
PoolManager `0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408`, PositionManager `0x4B2C77d209D3405F41a037Ec6c77F7F5b8e2ca80`,
StateView `0x571291b572ed32ce6751a2Cb2486EbEe8DEfB9B4`, V4Quoter `0x5e6B8B8AFA7e5CEF6C09dd2A67aBA9FB12C75623`.
USDC is Circle's test USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals, has `permit`, but GuardedSwap uses
a plain `approve`).

## Units and shapes

| Value | Type | Unit |
| --- | --- | --- |
| fee | `uint24` | Hundredths of a bip: `500` = 0.05%, `10_000` = 1%, at most `1_000_000` = 100%. Above 0 when a pool opens. |
| ETH amount | `uint128`/`uint256` | wei |
| USDC amount | `uint128`/`uint256` | 6 decimals: `1e6` = 1 USDC |
| `sqrtPriceX96` | `uint160` | Uniswap's Q64.96 square root of USDC units per wei. For `P` USDC per ETH: `sqrt(P * 1e6 / 1e18) * 2^96`. Tick `-202230` is about 1650.83 USDC per ETH. |
| `poolId` | `bytes32` | Uniswap's `PoolId`: `keccak256(abi.encode(poolKey))` |
| status | `uint8` | `0` open, `1` small cap, `2` narrowed, `3` blocked. The router's 2-bit pool judgment. |
| `change` | `uint64` | The pool's change number: `1` for its opening, then one more for each `setFee` |
| times | `uint40`/`uint64` | Block timestamps, seconds |
| `bps` | `uint256` | Basis points: `250` = 2.5% |

Every platform pool has the same key but its tick spacing:

```text
PoolKey {
  currency0:   0x0000000000000000000000000000000000000000   (native ETH)
  currency1:   USDC
  fee:         0x800000                                      (dynamic fee flag)
  tickSpacing: chosen by the hook: 60 for the first pool, 61 for the second, ...
  hooks:       OpenFeeHook
}
```

The hook chooses the tick spacing so nobody can pick a key and open another person's pool first. The key never comes
from the caller: read it with `keyOf(poolId)` or from `pools(...)`.

## OpenFeeHook

```solidity
function openPool(uint160 sqrtPriceX96, uint24 fee) payable returns (bytes32 poolId, int24 tickSpacing)
function setFee(bytes32 poolId, uint24 newFee) payable

function poolCount() view returns (uint256)
function pools(uint256 start, uint256 count) view returns (PoolView[] page)   // at most MAX_PAGE = 50
function keyOf(bytes32 poolId) view returns (PoolKey)                         // reverts UnknownPool
function ownerOf(bytes32 poolId) view returns (address)                       // 0 if unknown
function changeOf(bytes32 poolId) view returns (uint64)                       // 0 if unknown
function lastChangeAt(bytes32 poolId) view returns (uint64)
function feeOf(bytes32 poolId) view returns (uint24)
function watchFee() view returns (uint256)
function usdc() view returns (address)
function tank() view returns (address)
function FIRST_TICK_SPACING() view returns (int24)                            // 60
function MAX_PAGE() view returns (uint256)                                    // 50

struct PoolView {
  bytes32 poolId; PoolKey key; address owner; uint64 change; uint64 lastChangeAt; uint64 openedAtBlock; uint24 fee;
}

event PoolOpened(bytes32 indexed poolId, address indexed owner, int24 tickSpacing, uint160 sqrtPriceX96, uint24 fee)
event FeeUpdated(bytes32 indexed poolId, uint64 indexed change, uint24 oldFee, uint24 newFee)
// topic0 0x719d34036e3cda423e88e21063081d5e8cb30c72869afe9334f8872755a3e289

error OpenThroughHook()                         // PoolManager.initialize called directly with this hook
error NotPoolOwner(bytes32 poolId, address caller)
error UnknownPool(bytes32 poolId)
error WrongWatchFee(uint256 sent, uint256 required)
error ZeroFee()
error FeeUnchanged(uint24 fee)
error NoPoolsLeft()                             // tick spacing would pass 32767 (about 32,700 pools)
```

- `openPool` and `setFee` take exactly `watchFee()` as value (see [Watch fee](#watch-fee-and-what-the-watch-costs)).
- The owner is `msg.sender` of `openPool` and never changes. Only the owner calls `setFee`.
- `openPool` emits `PoolOpened` and then `FeeUpdated(poolId, 1, 0, fee)` in the same transaction. Reactive watches
  `FeeUpdated` only, so the opening is marked like any change.
- `pools(start, count)` returns pools in the order they were opened. Page with `start += page.length` until the page is
  shorter than asked.

## PoolGuardV2

```solidity
function statusOf(bytes32 poolId) view returns (uint8)       // a pool nobody reported reads 2 (narrowed)
function markOf(bytes32 poolId) view returns (Mark)
function stableSeconds() view returns (uint40)
function tester() view returns (address)
function owner() view returns (address)
function OPEN() / SMALL_CAP() / NARROWED() / BLOCKED() view returns (uint8)   // 0 / 1 / 2 / 3
function UNREPORTED_CHANGE() view returns (bytes32)                           // "unreported_change"

struct Mark {
  uint8 status;        // as statusOf
  uint40 markedAt;     // block time of the mark in force; 0 if never reported, and 0 after a reopen
  uint40 lastChangeAt; // block time the newest callback about the pool arrived (MarkKept included); 0 if none
  uint64 change;       // newest change number Reactive reported
  uint64 originBlock;  // Base Sepolia block of the change behind the mark in force
  bytes32 reason;      // "fee_changed" or "unreported_change", as bytes32 (right-padded ASCII)
  bytes32 originTx;    // transaction of that change; 0 for "unreported_change" until Reactive reports the change
}

// Only Reactive's callback proxy (0x476F44b11F5C942c58f4c8E3d0300E5710743585), for PoolReflexV2:
function mark(address reflex, bytes32 poolId, uint8 status, bytes32 reason, uint64 change, uint256 originBlock, bytes32 originTx)
// Only the tester:
function reopenTested(bytes32 poolId, uint64 change)
function markUnreported(bytes32 poolId)
// Only the owner (the operator):
function reopen(bytes32 poolId)              // emergency, no test
function setTester(address tester)           // once
function transferOwnership(address) / acceptOwnership()
// Anyone:
function coverDebt()                          // pays the callback proxy's debt from this contract's balance

event Marked(bytes32 indexed poolId, uint8 oldStatus, uint8 newStatus, bytes32 reason, uint64 change, uint256 originBlock, bytes32 indexed originTx)
event MarkKept(bytes32 indexed poolId, uint8 status, uint8 requested, bytes32 reason, uint64 change, uint256 originBlock, bytes32 indexed originTx)
event Reopened(bytes32 indexed poolId, uint8 oldStatus, uint64 change, bool tested, address indexed by, bytes32 indexed originTx)
event TesterSet(address indexed tester)

error NotTester()
error NotMarked(bytes32 poolId)                                  // reopening an open pool
error OperatorOnly(bytes32 poolId)                               // the tester cannot reopen a blocked pool
error ChangeNotReported(bytes32 poolId, uint64 tested, uint64 reported)
error NotStable(bytes32 poolId, uint256 retryAt)
```

Rules:

- Marks only tighten. A callback that asks for the same or a looser status emits `MarkKept` and only moves
  `lastChangeAt`. A report that arrives late (lower `change`) still tightens and never moves `change` back.
- One exception to "only moves `lastChangeAt`": when the mark in force is an `unreported_change` and Reactive's report of
  the newest change arrives, the mark takes that report's `reason`, `originBlock` and `originTx`. `status` and `markedAt`
  stay. The app then names the real transaction, and `Reopened.originTx` is that transaction.
- The first report about a pool always emits `Marked` with `oldStatus` 2, since an unreported pool reads 2.
- `Reopened.originTx` is the change behind the cleared mark (0 if there was none, for example an emergency reopen of a
  pool never reported). `tested` is true when the tester reopened it.
- The clock for "still" is the arrival of Reactive's callbacks on this chain, not anything the pool says.

## PoolTester

```solidity
function preview(bytes32 poolId) returns (Report)   // NOT view: call it with eth_call. Never reverts on a failed test.
function reopen(bytes32 poolId) returns (Report)    // anyone; reverts TestFailed unless the test passes
function flagUnreported(bytes32 poolId)             // anyone; narrows an open pool whose change Reactive missed

function maxFee() view returns (uint24)             // 10_000 (1%)                 default
function trialUsdc() view returns (uint128)         // 1e6 (1 USDC)                 default
function maxLossBps() view returns (uint256)        // 250 (2.5%)                   default
function unreportedAfter() view returns (uint64)    // 120 seconds                  default

enum Outcome {
  Passed,        // 0
  UnknownPool,   // 1  the hook did not open it
  AlreadyOpen,   // 2  nothing to reopen
  OperatorOnly,  // 3  blocked: only the operator reopens
  NotReported,   // 4  Reactive has not reported the newest change yet: wait for the mark
  NotStable,     // 5  the newest change is too fresh: retry at retryAt
  FeeTooHigh,    // 6  fee above maxFee: the owner lowers it (a new change, so the clock restarts)
  NoLiquidity,   // 7  the trial did not fill both ways
  LossTooHigh,   // 8  the round trip lost more than maxLossBps
  TrialFailed    // 9  anything else
}

struct Report {
  Outcome outcome; uint64 retryAt; uint8 status; uint24 fee; uint64 change; uint64 reported;
  uint256 ethOut; uint256 usdcBack; uint256 lossBps;
}

event PoolTested(bytes32 indexed poolId, address indexed caller, uint64 change, uint24 fee, uint256 ethOut, uint256 usdcBack, uint256 lossBps)

error TestFailed(bytes32 poolId, Outcome outcome, uint64 retryAt)   // Outcome is a uint8 in the ABI
error NothingToFlag(bytes32 poolId)
```

The test, in this order: the hook opened the pool; PoolGuard has it narrowed or small-cap (not open, not blocked); the
hook's `changeOf` equals the `change` PoolGuard has (no callback still on its way, none lost); `stableSeconds` passed
since `markOf(poolId).lastChangeAt`; fee ≤ `maxFee`; and a trial round trip of `trialUsdc` USDC → ETH → USDC in the
same transaction fills completely both ways and loses at most `maxLossBps`. The trial runs inside `PoolManager.unlock`
and is reverted, as V4Quoter does: it needs no funds and changes nothing.

`preview` and `reopen` run the same code. A pool with ETH-only liquidity passes: the trial buys ETH from the
liquidity and sells it back into the same range (unit test `test_ethOnlyPool_passes`, loss 10 bps at a 0.05% fee).

`flagUnreported` narrows a pool that is open on PoolGuard while the hook's `changeOf` is ahead of the reported `change`
and `unreportedAfter` seconds passed since the change. It only tightens; the pool reopens through the test after
Reactive reports again.

## GuardedSwap

```solidity
function swapExactIn(PoolKey key, bool zeroForOne, uint128 amountIn, uint128 minOut, uint256 deadline)
  payable returns (uint256 amountOut)
function isOpen(bytes32 poolId) view returns (bool open, uint8 status, uint64 change, uint64 reported)
function usdc() view returns (address)
function hook() view returns (address)
function guard() view returns (address)

event Swapped(bytes32 indexed poolId, address indexed trader, bool zeroForOne, uint256 amountIn, uint256 amountOut)

error PoolNotOpen(bytes32 poolId, uint8 status)                         // status 2 or 3
error PoolChangeNotReported(bytes32 poolId, uint64 change, uint64 reported)
error UnknownPool(bytes32 poolId)                                       // not a pool of this platform's hook
error Expired(uint256 deadline)
error InvalidAmount(uint256 amountIn)                                   // 0 or above 2^127 - 1
error ZeroMinOut()
error WrongValue(uint256 sent, uint256 required)
error TooLittleReceived(uint256 minOut, uint256 amountOut)
error PartialFill(uint256 filled, uint256 amountIn)
error ContractLocked()                                                  // re-entry
```

- `zeroForOne = true`: ETH → USDC. Send `amountIn` wei as value.
- `zeroForOne = false`: USDC → ETH. First `USDC.approve(GuardedSwap, amountIn)` (the exact amount), then call with no
  value.
- The output always goes to `msg.sender`. USDC is taken only from `msg.sender`. GuardedSwap calls nothing but the
  PoolManager and USDC, has no owner and no `receive`, and keeps no balance after a swap.
- The check runs in the swap's transaction: status must be below 2 **and** the hook's `changeOf` must equal the
  `change` PoolGuard has. The second check closes the second between a change and its mark, and stays closed if the
  mark never comes.
- "Cancelled: the pool just changed" in the app = `PoolNotOpen` or `PoolChangeNotReported`.
- `isOpen` is the same check as a view, for the app and other contracts.

## WatchTank

```solidity
function deposit() payable                     // the hook forwards watch fees here; anyone may add
receive() payable
function topUp() returns (uint256 toGuard, uint256 toReflex)   // anyone
function health() view returns (uint256 inTank, uint256 guardBalance, uint256 guardReserves, uint256 guardDebt)
function guard() / reflex() / callbackProxy() / faucet() / owner() view returns (address)
function refillAt() view returns (uint256)    // 0.001 ETH: every 5 changes   default
function GUARD_BPS() view returns (uint256)   // 500: 5% to PoolGuard's callback reserves, 95% to lREACT for PoolReflexV2
function heldForGuard() view returns (uint256)    // refused shares waiting for PoolGuard; never split again
function heldForReflex() view returns (uint256)   // refused shares, or what the faucet cap held back, waiting for PoolReflexV2
function MAX_FAUCET_REQUEST() view returns (uint256)   // 1 ETH: one faucet request carries no more (the faucet keeps the rest)
function TOP_UP_GAS() view returns (uint256)  // 420,000: gas every deposit must have left

event Deposited(address indexed from, uint256 amount)
event ToppedUp(uint256 toGuard, uint256 toReflex)
event TopUpRefused(address indexed target, uint256 amount)

error TargetsNotSet()
error NothingToSend()
error NeedMoreGas()        // a deposit got less than TOP_UP_GAS, whether or not a top-up was due
error TopUpInProgress()    // topUp called from inside a top-up
```

Gas: every deposit needs `TOP_UP_GAS` left, so `setFee` needs a gas limit of about 440,000 and `openPool` about
540,000 (measured in the unit tests), the same whether or not the deposit tops up. A wallet's `eth_estimateGas` finds
it; the gas actually used is far less. Because the limit does not depend on the tank, a top-up that becomes due
because someone else deposited first, between the estimate and the block, does not make the change fail.

A tool that sets the limit from the gas a simulation used fails here: `forge script` uses the gas used × 1.3, about
240,000 for `openPool` and 80,000 for `setFee` in a dry run, and both revert `NeedMoreGas`
(`test_gasLimits_forgesWouldRevert_visitsPass` in the Base Sepolia fork test). `Visit.s.sol` sets fixed limits,
700,000 for `openPool` and 600,000 for `setFee` (`test_visit_setsTheGasLimits`). An app sends what `eth_estimateGas`
returns, or a fixed 600,000 or more for `setFee` (700,000 for `openPool`); only the gas used is paid.

## PoolReflexV2 (Reactive Lasna)

```solidity
function react(LogRecord log)                    // only Reactive's system contract
function reflexFor(bytes32 kind) pure returns (uint8)
function setGuard(address guard)                 // owner, once
function coverDebt()                             // anyone
function originChainId() / destinationChainId() view returns (uint256)
function hook() / guard() / owner() view returns (address)
function FEE_UPDATED_TOPIC0() view returns (uint256)
function CALLBACK_GAS_LIMIT() view returns (uint64)   // 400_000

event Reflex(bytes32 indexed poolId, bytes32 reason, uint8 status, uint64 change, uint24 oldFee, uint24 newFee, uint256 originBlock, bytes32 indexed originTx)
```

One subscription: chain 84532, the hook's address, topic0 = `FeeUpdated`. Every `FeeUpdated` of every pool becomes one
`Reflex` on Lasna and one `mark` callback to PoolGuardV2 with status 2 (`fee_changed`).

## Visitor flows, in call order

All on Base Sepolia unless noted. "tx" is a transaction the visitor signs; "call" is `eth_call`.

**List pools**

1. call `hook.poolCount()`, then `hook.pools(start, 50)` until a short page.
2. for each pool: call `guard.markOf(poolId)` and `swapper.isOpen(poolId)` (or batch them with Multicall3).
3. live: logs `PoolOpened`, `FeeUpdated` (hook), `Marked`, `MarkKept`, `Reopened` (guard), `Swapped`; on Lasna `Reflex`.

**Open a pool and add ETH-only liquidity (two tx)**

1. call `hook.watchFee()`.
2. tx `hook.openPool{value: watchFee}(sqrtPriceX96, fee)`. Read `poolId` and `tickSpacing` from `PoolOpened`. The pool
   reads narrowed (2) from this moment.
3. call `hook.keyOf(poolId)` and `StateView.getSlot0(poolId)` for the tick.
4. tx `PositionManager.modifyLiquidities{value: amount + 1}(abi.encode(actions, params), deadline)` with
   `actions = [MINT_POSITION, SETTLE_PAIR, SWEEP]`,
   `params[0] = abi.encode(key, tickLower, tickUpper, liquidity, amount + 1, 0, visitor, "")`,
   `params[1] = abi.encode(ETH, USDC)`, `params[2] = abi.encode(ETH, visitor)`.
   `tickLower` is the first multiple of `tickSpacing` strictly above the current tick, `tickUpper` a few spacings above;
   `liquidity = LiquidityAmounts.getLiquidityForAmount0(sqrt(tickLower), sqrt(tickUpper), amount)`. The position NFT
   is the visitor's; no approval is needed. [`reflex/script/platform/Visit.s.sol`](reflex/script/platform/Visit.s.sol)
   `open` sends steps 2 and 4 with 10 spacings of width. At the starting price (tick `-202230`) 0.0005 ETH fails the
   1 USDC trial and about 0.0007 ETH passes; the scripts use 0.001 ETH, which the Base Sepolia fork test passes.
5. Reactive marks the opening about a second after step 2 (`Marked`, change 1). Then the pool needs its test to open.

**Remove my liquidity (one tx)**

tx `PositionManager.modifyLiquidities(abi.encode([DECREASE_LIQUIDITY, TAKE_PAIR], [abi.encode(tokenId, liquidity, 0,
0, ""), abi.encode(ETH, USDC, visitor)]), deadline)`. To close the position, use `BURN_POSITION` with
`abi.encode(tokenId, 0, 0, "")` in place of `DECREASE_LIQUIDITY` (`Visit.s.sol` `removeLiquidity`). An empty pool then
fails its next test with `NoLiquidity` (fork test `test_visitor_takesTheirLiquidityOut`).
Only the NFT's owner (or an approved address) can do this. Removing liquidity is not a change PoolGuard marks;
`minOut` on every swap covers it.

**Change my pool's fee (one tx)**

1. tx `hook.setFee{value: watchFee}(poolId, newFee)` → `FeeUpdated(poolId, change, oldFee, newFee)`.
2. at once: `swapper.isOpen` is false (`change` ahead of `reported`), so a swap reverts `PoolChangeNotReported`.
3. about a second later: Lasna `Reflex`, then Base `Marked` (or `MarkKept` if already narrowed). Swaps revert
   `PoolNotOpen(poolId, 2)`.

**Swap (one or two tx)**

1. call V4Quoter `quoteExactInputSingle({poolKey: key, zeroForOne, exactAmount: amountIn, hookData: ""})`.
2. `minOut = quote × (1 − slippage)`, `deadline = now + a few minutes`.
3. USDC in only: tx `USDC.approve(GuardedSwap, amountIn)`.
4. tx `swapper.swapExactIn{value: zeroForOne ? amountIn : 0}(key, zeroForOne, amountIn, minOut, deadline)`.
   A reverted swap costs gas only; the error says which pool and why.

**Reopen a pool (one call, one tx)**

1. call `tester.preview(poolId)` with `eth_call` (it is not `view`).
2. `NotStable`: wait until `retryAt`. `NotReported`: wait for the mark. Others: show the reason.
3. `Passed`: tx `tester.reopen(poolId)` → `PoolTested` and `Reopened(..., tested = true, by = tester, ...)`.
   The tx reverts `TestFailed(poolId, outcome, retryAt)` if the pool changed in between.

**Watch health**

1. call `tank.health()`: `guardDebt > 0` means marks have stopped arriving until the debt is paid.
2. on Lasna: PoolReflexV2's balance (`eth_getBalance`) and its debt to the system contract
   (`0x8888888888888888888888888888888888888888`, `debt(address)`). Debt above 0 means Reactive stopped reacting.
3. anyone may call `tank.topUp()`, `guard.coverDebt()` (Base) and `reflex.coverDebt()` (Lasna). lREACT that arrives at
   PoolReflexV2 pays its debt by itself when the transfer carries at least `COVER_GAS` (100,000) gas, as the faucet's
   delivery does; a 2,300-gas transfer leaves it for `coverDebt()`.

## What Reactive adds, and what it does not

GuardedSwap compares the hook's `changeOf(poolId)` with the `change` PoolGuardV2 last had reported. That comparison is
what refuses a pool in the very transaction after it changes, and it needs no Reactive: the hook counts its own
changes. Reactive is not what makes the refusal instant. What Reactive adds is what comes after the change:

- **A mark others read.** `statusOf`, `markOf` and the `Marked` events are a judgment any contract or app on Base Sepolia
  reads without knowing this hook, written by Reactive's callback rather than by the pool's owner.
- **Memory that outlasts the setting.** Putting the fee back (10% → 0.05%) is one more change, and marks only tighten:
  the pool stays narrowed until it passes its test. A late report of an older change still tightens.
- **A door that needs the report.** The tester reopens only the newest change Reactive reported. A report that is late or
  lost keeps the pool shut (`NotReported`), and `flagUnreported` narrows an open pool whose change was never reported.
- **A clock outside the pool.** `stableSeconds` runs from the arrival of Reactive's callbacks on this chain, not from
  anything the pool's owner sets.

What it does not add: the refusal itself is not faster with Reactive (the counter is in the same block), and changes
that are not fee changes (liquidity removed, the price pushed) are not marked. `minOut` and `PartialFill` cover those.

## Watch fee and what the watch costs

Every `FeeUpdated` costs two things: a `react` on Lasna, paid in lREACT by PoolReflexV2, and a `mark` callback on Base
Sepolia, paid in ETH by PoolGuardV2 from its reserves at the callback proxy (while those are empty, from its own
balance: see [The numbers](#the-numbers)). Reactive charges `gas price × coefficient × (gas used + extra gas)` for
each, also for a reverted `react` and a failed callback, and stops both while the contract owes anything
([economy](https://dev.reactive.network/economy)).

- **Who pays.** Each `openPool` and `setFee` must carry exactly `watchFee` = 0.0002 ETH. The hook passes it to WatchTank
  in the same call. When the tank holds `refillAt` (0.001 ETH, every fifth change) or more, the deposit sends 5% to the
  callback proxy for PoolGuardV2 (`depositTo`) and 95% to the lREACT faucet for PoolReflexV2 (`request`, 100 lREACT per
  ETH). If either refuses, the change still goes through and the money waits in the tank for `topUp()`. Only new
  money is split: a refused share waits for its own target (`heldForGuard`, `heldForReflex`), so PoolGuardV2 keeps
  exactly 5%. One faucet request carries at most 1 ETH: the Base Sepolia faucet gives lREACT for no more than the cap
  it holds (1 ETH, read from the faucet; its owner may change it) and keeps the rest. Reactive's
  [docs](https://dev.reactive.network/reactive-mainnet) say 5 ETH; the faucet's own cap is lower. The rest waits for the
  next top-up.
- **Why a fee and no cooldown.** A change without its fee is refused, so no change exists that the watch was not paid
  for. A cooldown would not limit spending (opening more pools gets around it) and could only make a real change wait,
  so there is none. Marking comes before saving money: nothing in the watch skips a change because funds are low.
- **What stops when the money runs out.** If PoolReflexV2 owes lREACT, Reactive stops calling `react`: changes get no
  `Reflex` and no mark. If PoolGuardV2 owes ETH at the proxy, callbacks stop: no mark lands. In both cases:
  - GuardedSwap stays safe: it compares the hook's change number with the reported one, so every pool that changed
    since the watch stopped refuses swaps (`PoolChangeNotReported`).
  - The tester stays safe: it cannot reopen a pool whose newest change was not reported.
  - `statusOf` can be stale: a pool that was open before the change still reads 0 until someone calls
    `tester.flagUnreported(poolId)` (after `unreportedAfter`). Readers that need the newest state compare
    `hook.changeOf(poolId)` with `markOf(poolId).change`, as `isOpen` does.
  - It resumes when the debt is paid: lREACT arriving at PoolReflexV2 pays its debt (see Watch health), and a
    `depositTo` at the proxy pays PoolGuardV2's debt first.

### The numbers

Measured on the first version (same `react` shape, one subscription, one callback): one change cost 0.012937 lREACT on
Lasna at the gas price of the day; PoolReflexV2's `react` adds the change number, so this version is counted at about
0.0133 lREACT.

Measured on this deployment (2026-12-02, 15 changes, [record](deployments/platform-latency-base-sepolia.json)):
PoolReflexV2 received 0.15 + 3 × 0.095 lREACT and holds 0.2398, so a change cost 0.0130 lREACT. PoolGuardV2 paid
0.0000104 ETH for the 15 callbacks, 0.00000069 ETH each on average, read from the proxy's `reserves(guard)` and the
guard's balance at each mark's block: 0.00000063 for 12 of them, 0.00000091 for changes 2 and 4, 0.00000102 for the
first. That is the size the first version counted (0.00000093). The first four came out of the guard's own balance
(0.0002 ETH at deployment, 0.000197 left), the rest out of its reserve at the proxy, which received 3 × 0.00005 ETH
and holds 0.000143. The callback transaction's L1 data fee (0.000014 to 0.00002 ETH in its receipts) is paid by
Reactive's sender and not charged to the guard.

| Per change | In | Out | Margin |
| --- | --- | --- | --- |
| PoolReflexV2 (lREACT) | 95% × 0.0002 ETH × 100 = 0.019 | 0.0130 × k | covers k ≤ 1.46 |
| PoolGuardV2 (ETH) | 5% × 0.0002 = 0.00001 | 0.00000069 × g | covers g ≤ 14.4 |

`k` is Lasna's gas price over the measured one, `g` the same for the callback's charge on Base Sepolia.

When the fee is short (k > 1.43), PoolReflexV2 runs on its starting fund and on what the operator adds:

- Shortfall per change: `0.0133 × k − 0.019` lREACT. At k = 2 that is 0.0076 lREACT; at k = 3, 0.0209.
- How long the starting fund lasts: `fund / shortfall` changes. The scripts fund 0.15 lREACT: about 20 changes at
  k = 2, 7 at k = 3, without end at k ≤ 1.43. The tank pays in every fifth change, so the fund also carries the first
  five changes (5 × 0.0133 × k = 0.067 lREACT at k = 1) and the faucet's delivery time.
- What the operator adds for N more changes: `N × shortfall` lREACT, that is `N × shortfall / 100` ETH through the
  faucet. 100 changes at k = 2: 0.76 lREACT (0.0076 ETH); at k = 3: 2.09 lREACT (0.0209 ETH). Sent straight to
  PoolReflexV2 it pays any debt on arrival.
- PoolGuardV2's share covers its callbacks with room: each change brings it 0.00001 ETH and costs it 0.00000069 on
  average. After the first visit it holds 0.000143 ETH at the proxy and 0.000197 ETH of its own, about 490 callbacks
  with nothing coming in. If it ever owes, the proxy holds back marks while it does, each top-up pays the debt first,
  and a change whose mark was held back stays closed (see Watch health). The operator can add ETH through the proxy's
  `depositTo(guard)` (`reflex/script/platform/FundGuard.s.sol`); 0.001 ETH carries about 1,450 callbacks at today's
  cost.

`watchFee` is fixed in the hook. If Lasna stays expensive, the answer is a new hook with a higher fee, not a change to
this one: a fee its owner can raise is a fee that can price pools out.

### Remaining risks

Not fixed by this design, each with the test that keeps it on record:

- **The test is a moment.** Liquidity can be added, the pool reopened and the liquidity removed in one transaction
  (`test_justInTimeLiquidity_passes_butNobodyTradesIntoAnEmptyPool`), and the price can be pushed before the trial
  (`test_pushedPrice_passes_butTheMinimumStillHolds`). Either way the trader is not hurt: an empty pool reverts
  `PartialFill`, a pushed price either pays more or reverts `TooLittleReceived`. Liquidity far from the price passes at
  its own price (`test_farLiquidity_isTestedAtItsOwnPrice`) and `minOut` refuses the trade.
- **Callbacks asked by someone else.** Another reactive contract can request callbacks with PoolGuardV2 as the
  recipient. The call fails (`testFuzz_callbacksAskedByOthers_doNothing`), but the proxy charges PoolGuardV2 for it. The
  attacker pays its own `react` on Lasna (0.0133 lREACT measured for this shape, about 0.00013 ETH at the faucet's
  rate); a callback cost PoolGuardV2 0.00000063 to 0.00000102 ETH when it marked, and the callback transaction's L1
  data fee is Reactive's, not the guard's. A debt from it is at most one callback, and the next `depositTo` pays it
  first. Asking for a callback to
  `pay` does nothing: the proxy overwrites the first argument with the asker's address, so the amount is out of range
  (the same test).
- **Gas prices.** Lasna's gas can rise above what `watchFee` covers ([The numbers](#the-numbers)). The faucet is a
  testnet service; if it stops, lREACT must be bridged or sent by hand, and the reflex's share stays in the tank with
  no other way out (`heldForReflex`): the tank sends money nowhere but its two targets.
- **The faucet's cap** is the faucet owner's to change. If it is lowered under 1 ETH, a top-up above the new cap loses
  the difference. A top-up is 0.00095 ETH unless someone sends the tank more than that at once.
- **The operator's emergency reopen** skips the test, also for a fee above `maxFee`. GuardedSwap still refuses the pool
  until its newest change is reported (`test_reopen_isTheOperatorsEmergency`,
  `test_operatorReopen_doesNotOpenAnUnreportedChange`).
- **A late callback after a reopen** closes the pool again, even for an older change (`test_aLateOlderReport_stillTightens`,
  `test_callbackAfterTheReopen_closesThePoolAgain`). It fails closed and costs one more test.
- **Before `setGuard`** PoolReflexV2 ignores changes (`test_beforeSetGuard_changesAreIgnored`). A pool opened between
  deployment steps 1 and 4 stays narrowed until its owner's next `setFee`. The scripts run the four steps back to back.
- **Changes missed while PoolReflexV2 owes.** Reactive stops calling `react` while the contract is in debt. Whether it
  delivers the missed events after the debt is paid is not in its docs. If it does not, those pools stay narrowed until
  their owners' next `setFee`, the same as before `setGuard`: closed, not open.
- **Setup races.** `setTargets`, `setTester` and `setGuard` are owner-only and one-time
  (`test_setTargets_onceByTheOwner`, `test_setTester_onceByTheOwner`, `test_setGuard_onceByTheOwner`). Nobody can set
  them first; until they are set, fees wait in the tank and nothing reopens (`test_beforeTargets_feesWait`,
  `test_beforeSetTester_nobodyReopens`). The deploy scripts read every setting back and stop if one is not theirs.
  Deploying the hook first at its CREATE2 address gives an identical hook.
- **Not marked:** a bad starting price, liquidity removal, thin liquidity. `minOut` and `PartialFill` protect the trader.
- **ETH forced into GuardedSwap** (self-destruct) stays there; nobody can spend it, a trader neither gains nor loses
  (`test_strayMoney_paysForNobody`).
- **Gas does not depend on the tank.** Every deposit needs `TOP_UP_GAS` left, whether or not a top-up is due. A
  wallet's estimate therefore covers a top-up that becomes due because someone deposited first
  (`test_aDepositThatBecomesDue_needsNoMoreGas`), and a low gas limit reverts `NeedMoreGas` instead of letting the
  top-up fail quietly, so gas estimation never picks the path where the tank keeps the money
  (`testFuzz_lowGas_cannotMakeATargetRefuseQuietly`, `test_topUpGas_coversTwoTargetsThatBurnEverything`). The price is
  a gas limit of about 440,000 for `setFee`; only the gas used is paid.
- **The hook fills up** after about 32,700 pools (`NoPoolsLeft`). Filling it costs `watchFee` per pool.

## Values settled by default (to confirm later)

| Value | Default | Where |
| --- | --- | --- |
| `watchFee` | 0.0002 ETH (1.43 times the measured Lasna cost, see [The numbers](#the-numbers)) | OpenFeeHook constructor |
| `stableSeconds` | 60 | PoolGuardV2 constructor |
| `maxFee` | 10_000 (1%) | PoolTester constructor |
| `trialUsdc` | 1 USDC | PoolTester constructor |
| `maxLossBps` | 250 (2.5%) | PoolTester constructor |
| `unreportedAfter` | 120 seconds | PoolTester constructor |
| `refillAt` | 0.001 ETH | WatchTank constructor |
| `GUARD_BPS` | 5% | WatchTank constant |
| first tick spacing | 60, then +1 per pool | OpenFeeHook constant |
| callback gas limit | 400,000 | PoolReflexV2 constant |
| PoolReflexV2 starting fund | 0.15 lREACT | deploy script |
| PoolGuardV2 starting fund | 0.0002 ETH | deploy script |

## Deployment

Scripts in [`reflex/script/platform/`](reflex/script/platform), settings in `PlatformConfig.sol`. Each step can run
again: what exists is kept and its settings are checked.

1. Base Sepolia, `DeployTankAndHook.s.sol` (2 tx): `WatchTank`, then `OpenFeeHook` through the CREATE2 deployer at the
   first salt whose address carries only the `beforeInitialize` flag.
2. Lasna, `DeployReflexV2.s.sol` (1 tx): `PoolReflexV2{value: 0.15 lREACT}` with the hook's address.
3. Base Sepolia, `DeployGuardAndTester.s.sol` (5 tx): `PoolGuardV2{value: 0.0002 ETH}` with PoolReflexV2's address →
   `PoolTester` → `GuardedSwap` → `guard.setTester(tester)` → `tank.setTargets(guard, reflex)`.
4. Lasna, `SetGuardV2.s.sol` (1 tx): `reflex.setGuard(guard)`.

Lasna asks a sender to hold `gas limit × max fee + value` before it accepts a transaction, and forge's default max fee
is twice the base fee: step 2 would ask about 0.36 lREACT for 0.15 sent. The person's script sends Lasna transactions
at 1.25 times the current base fee (`--with-gas-price`). If the wallet is still short, it first buys what is missing
with `BuyLreact.s.sol` (Base Sepolia ETH through the faucet, at most 1 ETH) and waits for it on Lasna.

`Visit.s.sol` is what a visitor does, one action per call: `open`, `addLiquidity`, `setFee`, `reopen` (runs the preview
first and sends nothing unless it passes), `swap` (at 99% of the V4Quoter quote), `removeLiquidity`.
`RehearseMark.s.sol` plays Reactive's part on a local fork only.

The fork test [`reflex/test-fork/platform/PlatformFork.t.sol`](reflex/test-fork/platform/PlatformFork.t.sol) deploys with
these same scripts on a fork of Base Sepolia, against Uniswap's PoolManager, PositionManager and V4Quoter and Reactive's
callback proxy and faucet, and runs a visitor from opening to reopening (`FOUNDRY_PROFILE=fork forge test` in `reflex/`).

## Records

[`reflex/scripts/platform.mjs`](reflex/scripts/platform.mjs) reads the chains and holds no key:

- `deployments/platform-base-sepolia.json` (`despell-platform/1`): addresses with explorer links, deployment
  transactions, settings read back from the chains, wiring checks, and the visit: its transactions, the refused swaps
  (`eth_call` of `swapExactIn` at a pinned block, with the revert data and the mark at that block), the tester's
  previews, reopens, tests, swaps and top-ups.
- `deployments/platform-latency-base-sepolia.json` (`despell-platform-latency/1`): every `FeeUpdated` of the pool,
  matched by its transaction and change number with PoolReflexV2's `Reflex` on Lasna and PoolGuardV2's `Marked` or
  `MarkKept`, in seconds and blocks, with the median. A `MarkKept` run records the status in force and the one asked for.

A refused swap is recorded as an `eth_call` because a wallet does not send a transaction that its own simulation says
will revert; a reverted transaction on chain appears only when the pool changes between the simulation and the block.
