import { parseAbi, type Abi, type AbiEvent, type AbiFunction } from "viem";
import guardJson from "@despell-lab/reactive/platform/abi/PoolGuardV2.json";
import guardedSwapJson from "@despell-lab/reactive/platform/abi/GuardedSwap.json";
import hookJson from "@despell-lab/reactive/platform/abi/OpenFeeHook.json";
import reflexJson from "@despell-lab/reactive/platform/abi/PoolReflexV2.json";
import tankJson from "@despell-lab/reactive/platform/abi/WatchTank.json";
import testerJson from "@despell-lab/reactive/platform/abi/PoolTester.json";

/*
  The platform's ABIs are the ones the contracts export
  (reactive/platform/abi). What the app uses of each is written out below for
  its types, and `pick` takes exactly those items out of the exported file:
  an item the contracts no longer have, or have in another shape, fails the
  import, so the build and every test.
*/

type Item = Abi[number];
type Param = { type: string; name?: string; indexed?: boolean; components?: readonly Param[] };

/** The parts of a parameter list that decide how it is encoded and read: types, names, what is indexed. */
const shape = (params: readonly unknown[], named = true): unknown[] =>
  (params as readonly Param[]).map((p) => [p.type, named ? (p.name ?? "") : "", p.indexed ?? false, p.components ? shape(p.components) : []]);

/** One item as text: two items with the same text encode and decode the same way. */
function label(x: Item): string {
  if (!("name" in x)) return x.type;
  const { type, name, inputs } = x as AbiFunction | AbiEvent;
  // A function's own outputs are read by position; only the names inside a struct matter.
  const out = x.type === "function" ? ` -> ${JSON.stringify(shape(x.outputs, false))} ${x.stateMutability}` : "";
  return `${type} ${name} ${JSON.stringify(shape(inputs))}${out}`;
}

/** The exported ABI's own items for what `wanted` lists; throws when one is missing or differs. */
export function pick<const T extends Abi>(contract: string, exported: unknown, wanted: T): T {
  const have = new Map((exported as Abi).map((x) => [label(x), x]));
  return wanted.map((w) => {
    const item = have.get(label(w));
    if (!item) throw new Error(`${contract}: the exported ABI has no ${label(w)}`);
    return item;
  }) as unknown as T;
}

const POOL_KEY = "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }";

export const hookAbi = pick(
  "OpenFeeHook",
  hookJson,
  parseAbi([
    POOL_KEY,
    "struct PoolView { bytes32 poolId; PoolKey key; address owner; uint64 change; uint64 lastChangeAt; uint64 openedAtBlock; uint24 fee; }",
    "function poolCount() view returns (uint256)",
    "function pools(uint256 start, uint256 count) view returns (PoolView[] page)",
    "function watchFee() view returns (uint256)",
    "function openPool(uint160 sqrtPriceX96, uint24 fee) payable returns (bytes32 poolId, int24 tickSpacing)",
    "function setFee(bytes32 poolId, uint24 newFee) payable",
    "event PoolOpened(bytes32 indexed poolId, address indexed owner, int24 tickSpacing, uint160 sqrtPriceX96, uint24 fee)",
    "event FeeUpdated(bytes32 indexed poolId, uint64 indexed change, uint24 oldFee, uint24 newFee)",
    "error NotPoolOwner(bytes32 poolId, address caller)",
    "error UnknownPool(bytes32 poolId)",
    "error WrongWatchFee(uint256 sent, uint256 required)",
    "error ZeroFee()",
    "error FeeUnchanged(uint24 fee)",
    "error NoPoolsLeft()",
  ]),
);

export const guardAbi = pick(
  "PoolGuardV2",
  guardJson,
  parseAbi([
    "struct Mark { uint8 status; uint40 markedAt; uint40 lastChangeAt; uint64 change; uint64 originBlock; bytes32 reason; bytes32 originTx; }",
    "function statusOf(bytes32 poolId) view returns (uint8)",
    "function markOf(bytes32 poolId) view returns (Mark)",
    "function stableSeconds() view returns (uint40)",
    "event Marked(bytes32 indexed poolId, uint8 oldStatus, uint8 newStatus, bytes32 reason, uint64 change, uint256 originBlock, bytes32 indexed originTx)",
    "event MarkKept(bytes32 indexed poolId, uint8 status, uint8 requested, bytes32 reason, uint64 change, uint256 originBlock, bytes32 indexed originTx)",
    "event Reopened(bytes32 indexed poolId, uint8 oldStatus, uint64 change, bool tested, address indexed by, bytes32 indexed originTx)",
    "error NotMarked(bytes32 poolId)",
    "error OperatorOnly(bytes32 poolId)",
    "error ChangeNotReported(bytes32 poolId, uint64 tested, uint64 reported)",
    "error NotStable(bytes32 poolId, uint256 retryAt)",
  ]),
);

export const guardedSwapAbi = pick(
  "GuardedSwap",
  guardedSwapJson,
  parseAbi([
    POOL_KEY,
    "function swapExactIn(PoolKey key, bool zeroForOne, uint128 amountIn, uint128 minOut, uint256 deadline) payable returns (uint256 amountOut)",
    "function isOpen(bytes32 poolId) view returns (bool open, uint8 status, uint64 change, uint64 reported)",
    "event Swapped(bytes32 indexed poolId, address indexed trader, bool zeroForOne, uint256 amountIn, uint256 amountOut)",
    "error PoolNotOpen(bytes32 poolId, uint8 status)",
    "error PoolChangeNotReported(bytes32 poolId, uint64 change, uint64 reported)",
    "error UnknownPool(bytes32 poolId)",
    "error Expired(uint256 deadline)",
    "error InvalidAmount(uint256 amountIn)",
    "error ZeroMinOut()",
    "error WrongValue(uint256 sent, uint256 required)",
    "error TooLittleReceived(uint256 minOut, uint256 amountOut)",
    "error PartialFill(uint256 filled, uint256 amountIn)",
    "error ContractLocked()",
  ]),
);

export const testerAbi = pick(
  "PoolTester",
  testerJson,
  parseAbi([
    "struct Report { uint8 outcome; uint64 retryAt; uint8 status; uint24 fee; uint64 change; uint64 reported; uint256 ethOut; uint256 usdcBack; uint256 lossBps; }",
    "function preview(bytes32 poolId) returns (Report report)",
    "function reopen(bytes32 poolId) returns (Report report)",
    "function flagUnreported(bytes32 poolId)",
    "function maxFee() view returns (uint24)",
    "function trialUsdc() view returns (uint128)",
    "function maxLossBps() view returns (uint256)",
    "function unreportedAfter() view returns (uint64)",
    "event PoolTested(bytes32 indexed poolId, address indexed caller, uint64 change, uint24 fee, uint256 ethOut, uint256 usdcBack, uint256 lossBps)",
    "error TestFailed(bytes32 poolId, uint8 outcome, uint64 retryAt)",
    "error NothingToFlag(bytes32 poolId)",
  ]),
);

export const tankAbi = pick(
  "WatchTank",
  tankJson,
  parseAbi([
    "function health() view returns (uint256 inTank, uint256 guardBalance, uint256 guardReserves, uint256 guardDebt)",
    "function topUp() returns (uint256 toGuard, uint256 toReflex)",
    "error TargetsNotSet()",
    "error NothingToSend()",
    "error NeedMoreGas()",
    "error TopUpInProgress()",
  ]),
);

export const reflexAbi = pick(
  "PoolReflexV2",
  reflexJson,
  parseAbi([
    "event Reflex(bytes32 indexed poolId, bytes32 reason, uint8 status, uint64 change, uint24 oldFee, uint24 newFee, uint256 originBlock, bytes32 indexed originTx)",
  ]),
);

/** Reactive's callback proxy and system contract answer these (reactive-lib IPayable). */
export const payableAbi = parseAbi(["function debt(address payer) view returns (uint256)"]);

export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

export const multicall3Abi = parseAbi([
  "function getEthBalance(address addr) view returns (uint256 balance)",
  "function getBlockNumber() view returns (uint256 blockNumber)",
  "function getCurrentBlockTimestamp() view returns (uint256 timestamp)",
]);

export const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);

/** Not a view on chain (it swaps and reverts); declared as one so it can be batched in an eth_call. */
export const quoterAbi = parseAbi([
  POOL_KEY,
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) view returns (uint256 amountOut, uint256 gasEstimate)",
]);

/** Uniswap v4 PositionManager (an ERC-721): what adding and removing liquidity need. */
export const positionManagerAbi = parseAbi([
  "function modifyLiquidities(bytes unlockData, uint256 deadline) payable",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getPositionLiquidity(uint256 tokenId) view returns (uint128)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed id)",
  "error DeadlinePassed(uint256 deadline)",
  "error MaximumAmountExceeded(uint128 maximumAmount, uint128 amountRequested)",
  "error MinimumAmountInsufficient(uint128 minimumAmount, uint128 amountReceived)",
  "error NotApproved(address caller)",
]);

/** PoolManager's event for every liquidity change; `salt` is the PositionManager token id. */
export const poolManagerAbi = parseAbi([
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
]);

/** Every error a failing call here can come back with, whichever contract raised it, once each. */
export const errorsAbi: Abi = [...new Map([...guardedSwapAbi, ...hookAbi, ...testerAbi, ...guardAbi, ...tankAbi, ...positionManagerAbi].filter((x) => x.type === "error").map((x) => [label(x as Item), x as Item])).values()];
