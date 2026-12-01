import { parseAbi } from "viem";

/* Only the functions, events and errors the product builds, decodes or reads (reactive/src/platform). */

const KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";

export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

export const multicall3Abi = parseAbi(["function getEthBalance(address addr) view returns (uint256)"]);

export const hookAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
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
]);

export const guardAbi = parseAbi([
  "struct Mark { uint8 status; uint40 markedAt; uint40 lastChangeAt; uint64 change; uint64 originBlock; bytes32 reason; bytes32 originTx; }",
  "function statusOf(bytes32 poolId) view returns (uint8)",
  "function markOf(bytes32 poolId) view returns (Mark)",
  "function stableSeconds() view returns (uint40)",
]);

export const guardedSwapAbi = parseAbi([
  `function swapExactIn(${KEY} key, bool zeroForOne, uint128 amountIn, uint128 minOut, uint256 deadline) payable returns (uint256 amountOut)`,
  "function isOpen(bytes32 poolId) view returns (bool open, uint8 status, uint64 change, uint64 reported)",
  "event Swapped(bytes32 indexed poolId, address indexed trader, bool zeroForOne, uint256 amountIn, uint256 amountOut)",
  "error PoolNotOpen(bytes32 poolId, uint8 status)",
  "error PoolChangeNotReported(bytes32 poolId, uint64 change, uint64 reported)",
  "error UnknownPool(bytes32 poolId)",
  "error Expired(uint256 deadline)",
  "error ZeroAmount()",
  "error ZeroMinOut()",
  "error WrongValue(uint256 sent, uint256 required)",
  "error TooLittleReceived(uint256 minOut, uint256 amountOut)",
  "error PartialFill(uint256 filled, uint256 amountIn)",
]);

export const testerAbi = parseAbi([
  "struct Report { uint8 outcome; uint64 retryAt; uint8 status; uint24 fee; uint64 change; uint64 reported; uint256 ethOut; uint256 usdcBack; uint256 lossBps; }",
  "function preview(bytes32 poolId) returns (Report)",
  "function reopen(bytes32 poolId) returns (Report report)",
  "function flagUnreported(bytes32 poolId)",
  "function maxFee() view returns (uint24)",
  "function trialUsdc() view returns (uint128)",
  "function maxLossBps() view returns (uint256)",
  "function unreportedAfter() view returns (uint64)",
  "event PoolTested(bytes32 indexed poolId, address indexed caller, uint64 change, uint24 fee, uint256 ethOut, uint256 usdcBack, uint256 lossBps)",
  "error TestFailed(bytes32 poolId, uint8 outcome, uint64 retryAt)",
  "error NothingToFlag(bytes32 poolId)",
]);

export const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);

/** Not a view on chain (it swaps and reverts); declared as one so it can be batched in an eth_call. */
export const quoterAbi = parseAbi([
  `function quoteExactInputSingle((${KEY} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) view returns (uint256 amountOut, uint256 gasEstimate)`,
]);

/** Errors a failing call can come back with, whichever contract raised it. */
export const errorsAbi = [...guardedSwapAbi, ...hookAbi, ...testerAbi].filter((x) => x.type === "error");

/** PoolGuard's events (reactive/reflex/src/PoolGuard.sol). */
export const guardEvents = parseAbi([
  "event Marked(bytes32 indexed poolId, uint8 oldStatus, uint8 newStatus, bytes32 reason, uint256 originBlock, bytes32 indexed originTx)",
  "event MarkKept(bytes32 indexed poolId, uint8 status, uint8 requested, bytes32 reason, bytes32 indexed originTx)",
  "event Reopened(bytes32 indexed poolId, uint8 oldStatus)",
]);

/** PoolReflex's event on Lasna (reactive/reflex/src/PoolReflex.sol). */
export const reflexEvents = parseAbi([
  "event Reflex(bytes32 indexed poolId, bytes32 reason, uint8 status, uint24 oldFee, uint24 newFee, uint256 originBlock, bytes32 indexed originTx)",
]);
