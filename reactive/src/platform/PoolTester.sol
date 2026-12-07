// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {ParseBytes} from "v4-core/src/libraries/ParseBytes.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {SafeCallback} from "v4-periphery/src/base/SafeCallback.sol";

import {IOpenFeeHook} from "./interfaces/IOpenFeeHook.sol";
import {IPoolGuardV2} from "./interfaces/IPoolGuardV2.sol";

/// @title PoolTester
/// @notice Reopens a narrowed pool when it passes a test on chain. Anyone may call it; it holds and moves no money.
/// @dev The test, in order: the hook opened the pool; PoolGuard has it narrowed; Reactive has reported the pool's
///      newest change; nothing changed for PoolGuard's stable time; the fee is at most `maxFee`; and a trial round
///      trip USDC -> ETH -> USDC in this transaction fills both ways and loses at most `maxLossBps`. The trial swaps
///      run inside `unlock` and are then reverted, as V4Quoter does, so they need no funds and leave no trace.
///      A pool with no liquidity cannot fill the trial, so it cannot pass.
contract PoolTester is SafeCallback {
    using ParseBytes for bytes;

    uint8 private constant OPEN = 0;
    uint8 private constant BLOCKED = 3;

    /// @notice How the test came out. `Passed` is the only outcome that reopens.
    enum Outcome {
        Passed,
        UnknownPool, // this hook did not open the pool
        AlreadyOpen, // nothing to reopen
        OperatorOnly, // blocked: only PoolGuard's owner reopens
        NotReported, // Reactive has not reported the newest change yet
        NotStable, // the newest change is too fresh; see retryAt
        FeeTooHigh, // the fee is above maxFee
        NoLiquidity, // the trial did not fill both ways
        LossTooHigh, // the round trip lost more than maxLossBps
        TrialFailed // the trial reverted in some other way
    }

    /// @param outcome The first check that failed, or `Passed`.
    /// @param retryAt For `NotStable`, the block time from which the stable time has passed. Otherwise 0.
    /// @param status PoolGuard's status now.
    /// @param fee The pool's LP fee now.
    /// @param change The hook's change number, and `reported` the one Reactive reported.
    /// @param ethOut ETH (wei) the trial bought, `usdcBack` the USDC selling it returned, `lossBps` the loss.
    struct Report {
        Outcome outcome;
        uint64 retryAt;
        uint8 status;
        uint24 fee;
        uint64 change;
        uint64 reported;
        uint256 ethOut;
        uint256 usdcBack;
        uint256 lossBps;
    }

    IOpenFeeHook public immutable hook;
    IPoolGuardV2 public immutable guard;
    /// @notice Highest LP fee a pool may reopen with, in hundredths of a bip.
    uint24 public immutable maxFee;
    /// @notice USDC (6 decimals) the trial spends.
    uint128 public immutable trialUsdc;
    /// @notice Most the trial's round trip may lose, in basis points. Two fees of `maxFee` must fit.
    uint256 public immutable maxLossBps;
    /// @notice Seconds after which a change Reactive has not reported may be flagged by anyone.
    uint64 public immutable unreportedAfter;

    /// @notice A pool passed and was reopened.
    event PoolTested(
        bytes32 indexed poolId,
        address indexed caller,
        uint64 change,
        uint24 fee,
        uint256 ethOut,
        uint256 usdcBack,
        uint256 lossBps
    );

    error TestFailed(bytes32 poolId, Outcome outcome, uint64 retryAt);
    /// @dev Nothing to flag: the newest change was reported, is too fresh, or the pool is not open.
    error NothingToFlag(bytes32 poolId);
    /// @dev Carries the trial's result out of `unlock`; everything the trial did is undone with it.
    error TrialDone(bool filled, uint256 ethOut, uint256 usdcBack);

    constructor(
        IPoolManager poolManager_,
        IOpenFeeHook hook_,
        IPoolGuardV2 guard_,
        uint24 maxFee_,
        uint128 trialUsdc_,
        uint256 maxLossBps_,
        uint64 unreportedAfter_
    ) SafeCallback(poolManager_) {
        hook = hook_;
        guard = guard_;
        maxFee = maxFee_;
        trialUsdc = trialUsdc_;
        maxLossBps = maxLossBps_;
        unreportedAfter = unreportedAfter_;
    }

    /// @notice Runs the test without reopening anything, with the same code `reopen` uses. Not a view because the
    ///         trial swaps and reverts: call it with `eth_call`. It does not revert on a failed test.
    function preview(bytes32 poolId) external returns (Report memory) {
        return _test(poolId);
    }

    /// @notice Runs the test and reopens the pool if it passes. Reverts with `TestFailed` if it does not.
    function reopen(bytes32 poolId) external returns (Report memory report) {
        report = _test(poolId);
        if (report.outcome != Outcome.Passed) revert TestFailed(poolId, report.outcome, report.retryAt);
        guard.reopenTested(poolId, report.change);
        emit PoolTested(poolId, msg.sender, report.change, report.fee, report.ethOut, report.usdcBack, report.lossBps);
    }

    /// @notice Narrows an open pool whose newest change Reactive did not report within `unreportedAfter`. Anyone may
    ///         call it. It only tightens; the pool reopens through the test once Reactive reports again.
    function flagUnreported(bytes32 poolId) external {
        uint64 change = hook.changeOf(poolId);
        IPoolGuardV2.Mark memory mark = guard.markOf(poolId);
        if (
            mark.status != OPEN || change <= mark.change
                || block.timestamp < uint256(hook.lastChangeAt(poolId)) + unreportedAfter
        ) revert NothingToFlag(poolId);
        guard.markUnreported(poolId);
    }

    function _test(bytes32 poolId) private returns (Report memory report) {
        IPoolGuardV2.Mark memory mark = guard.markOf(poolId);
        report.status = mark.status;
        report.reported = mark.change;
        report.change = hook.changeOf(poolId);
        if (report.change == 0) {
            report.outcome = Outcome.UnknownPool;
            return report;
        }
        report.fee = hook.feeOf(poolId);

        if (mark.status == OPEN) {
            report.outcome = Outcome.AlreadyOpen;
        } else if (mark.status >= BLOCKED) {
            report.outcome = Outcome.OperatorOnly;
        } else if (report.change != report.reported) {
            report.outcome = Outcome.NotReported;
        } else if (block.timestamp < uint256(mark.lastChangeAt) + guard.stableSeconds()) {
            report.outcome = Outcome.NotStable;
            report.retryAt = uint64(mark.lastChangeAt) + guard.stableSeconds();
        } else if (report.fee > maxFee) {
            report.outcome = Outcome.FeeTooHigh;
        } else {
            _trial(poolId, report);
        }
    }

    function _trial(bytes32 poolId, Report memory report) private {
        try poolManager.unlock(abi.encode(hook.keyOf(poolId))) {
            // `_unlockCallback` always reverts.
            report.outcome = Outcome.TrialFailed;
        } catch (bytes memory reason) {
            if (reason.length != 100 || reason.parseSelector() != TrialDone.selector) {
                report.outcome = Outcome.TrialFailed;
                return;
            }
            bool filled;
            (filled, report.ethOut, report.usdcBack) = _decodeTrial(reason);
            if (!filled) {
                report.outcome = Outcome.NoLiquidity;
                return;
            }
            uint256 loss = report.usdcBack < trialUsdc ? trialUsdc - report.usdcBack : 0;
            report.lossBps = (loss * 10_000 + trialUsdc - 1) / trialUsdc;
            report.outcome = report.lossBps > maxLossBps ? Outcome.LossTooHigh : Outcome.Passed;
        }
    }

    /// @dev Buys ETH with `trialUsdc`, sells all of it back, and reverts with what came out.
    function _unlockCallback(bytes calldata data) internal override returns (bytes memory) {
        PoolKey memory key = abi.decode(data, (PoolKey));
        BalanceDelta bought = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: false,
                amountSpecified: -int256(uint256(trialUsdc)),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        uint256 ethOut = bought.amount0() > 0 ? uint128(bought.amount0()) : 0;
        if (ethOut == 0 || int256(bought.amount1()) != -int256(uint256(trialUsdc))) revert TrialDone(false, ethOut, 0);

        BalanceDelta sold = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: true, amountSpecified: -int256(ethOut), sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            ""
        );
        uint256 usdcBack = sold.amount1() > 0 ? uint128(sold.amount1()) : 0;
        revert TrialDone(int256(sold.amount0()) == -int256(ethOut), ethOut, usdcBack);
    }

    function _decodeTrial(bytes memory reason) private pure returns (bool filled, uint256 ethOut, uint256 usdcBack) {
        assembly ("memory-safe") {
            filled := mload(add(reason, 0x24))
            ethOut := mload(add(reason, 0x44))
            usdcBack := mload(add(reason, 0x64))
        }
    }
}
