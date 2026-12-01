// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {SafeCallback} from "v4-periphery/src/base/SafeCallback.sol";
import {ReentrancyLock} from "v4-periphery/src/base/ReentrancyLock.sol";

import {IOpenFeeHook} from "./interfaces/IOpenFeeHook.sol";
import {IPoolGuardV2} from "./interfaces/IPoolGuardV2.sol";

/// @title GuardedSwap
/// @notice Exact-input ETH/USDC swaps through the platform's pools, stopped on chain when the pool is marked.
/// @dev Two checks in the same transaction as the swap: PoolGuard's status must be below narrowed, and the pool's
///      newest change must be one Reactive has reported. The second closes the second between a change and its mark,
///      and keeps it closed if a mark never comes.
///      It takes USDC only from `msg.sender`, sends the output only to `msg.sender`, calls nothing but the
///      PoolManager and USDC, and keeps nothing: the input goes straight to the PoolManager. There is no owner.
contract GuardedSwap is SafeCallback, ReentrancyLock {
    using SafeERC20 for IERC20;

    uint8 private constant NARROWED = 2;

    IOpenFeeHook public immutable hook;
    IPoolGuardV2 public immutable guard;
    IERC20 public immutable usdc;

    event Swapped(bytes32 indexed poolId, address indexed trader, bool zeroForOne, uint256 amountIn, uint256 amountOut);

    /// @dev The pool is narrowed or blocked on PoolGuard.
    error PoolNotOpen(bytes32 poolId, uint8 status);
    /// @dev The pool changed and Reactive has not reported that change yet.
    error PoolChangeNotReported(bytes32 poolId, uint64 change, uint64 reported);
    /// @dev The key is not a pool this platform's hook opened.
    error UnknownPool(bytes32 poolId);
    error Expired(uint256 deadline);
    /// @dev `amountIn` is 0 or above 2^127 - 1.
    error InvalidAmount(uint256 amountIn);
    /// @dev A swap with no minimum would accept any price.
    error ZeroMinOut();
    /// @dev For ETH in, send exactly `amountIn`. For USDC in, send no ETH.
    error WrongValue(uint256 sent, uint256 required);
    error TooLittleReceived(uint256 minOut, uint256 amountOut);
    /// @dev The pool could not take the whole input.
    error PartialFill(uint256 filled, uint256 amountIn);

    constructor(IPoolManager poolManager_, IOpenFeeHook hook_, IPoolGuardV2 guard_) SafeCallback(poolManager_) {
        hook = hook_;
        guard = guard_;
        usdc = IERC20(hook_.usdc());
    }

    /// @notice Swaps exactly `amountIn` through one pool and pays the output to the caller.
    /// @param key The pool. Any key whose id the platform's hook did not open is refused.
    /// @param zeroForOne True for ETH -> USDC (send `amountIn` as value), false for USDC -> ETH (approve `amountIn`
    ///        USDC to this contract first and send no value).
    /// @param amountIn Input, in wei or in USDC units (6 decimals).
    /// @param minOut Least output to accept, above 0.
    /// @param deadline Last block time at which the swap may run.
    function swapExactIn(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint128 minOut, uint256 deadline)
        external
        payable
        isNotLocked
        returns (uint256 amountOut)
    {
        if (block.timestamp > deadline) revert Expired(deadline);
        if (amountIn == 0 || amountIn > uint128(type(int128).max)) revert InvalidAmount(amountIn);
        if (minOut == 0) revert ZeroMinOut();
        uint256 value = zeroForOne ? amountIn : 0;
        if (msg.value != value) revert WrongValue(msg.value, value);

        bytes32 poolId = PoolId.unwrap(key.toId());
        _requireOpen(poolId);
        amountOut = abi.decode(poolManager.unlock(abi.encode(key, zeroForOne, amountIn, msg.sender)), (uint256));
        if (amountOut < minOut) revert TooLittleReceived(minOut, amountOut);
        emit Swapped(poolId, msg.sender, zeroForOne, amountIn, amountOut);
    }

    /// @notice Whether `swapExactIn` would let a swap through this pool now, for quotes and other contracts.
    function isOpen(bytes32 poolId) external view returns (bool open, uint8 status, uint64 change, uint64 reported) {
        IPoolGuardV2.Mark memory mark = guard.markOf(poolId);
        status = mark.status;
        reported = mark.change;
        change = hook.changeOf(poolId);
        open = change != 0 && status < NARROWED && change == reported;
    }

    function _requireOpen(bytes32 poolId) private view {
        uint64 change = hook.changeOf(poolId);
        // The id is the hash of the whole key, so a known id means our hook, ETH, USDC and our spacing.
        if (change == 0) revert UnknownPool(poolId);
        uint8 status = guard.statusOf(poolId);
        if (status >= NARROWED) revert PoolNotOpen(poolId, status);
        uint64 reported = guard.markOf(poolId).change;
        if (change != reported) revert PoolChangeNotReported(poolId, change, reported);
    }

    function _unlockCallback(bytes calldata data) internal override returns (bytes memory) {
        (PoolKey memory key, bool zeroForOne, uint128 amountIn, address trader) =
            abi.decode(data, (PoolKey, bool, uint128, address));
        BalanceDelta delta = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(uint256(amountIn)),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        (int128 inDelta, int128 outDelta) =
            zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
        if (int256(inDelta) != -int256(uint256(amountIn))) revert PartialFill(uint128(-inDelta), amountIn);
        uint256 amountOut = uint128(outDelta);

        (Currency input, Currency output) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        poolManager.sync(input);
        if (zeroForOne) {
            poolManager.settle{value: amountIn}();
        } else {
            usdc.safeTransferFrom(trader, address(poolManager), amountIn);
            poolManager.settle();
        }
        poolManager.take(output, trader, amountOut);
        return abi.encode(amountOut);
    }
}
