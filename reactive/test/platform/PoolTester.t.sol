// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {ImmutableState} from "v4-periphery/src/base/ImmutableState.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {PlatformBase} from "./PlatformBase.sol";
import {GuardedSwap} from "../../src/platform/GuardedSwap.sol";
import {PoolTester} from "../../src/platform/PoolTester.sol";
import {PoolMarks} from "../../src/platform/PoolMarks.sol";

/// @notice Adds liquidity, reopens the pool and takes the liquidity out again, in one transaction.
contract JustInTime {
    PoolModifyLiquidityTest immutable router;
    PoolTester immutable tester;

    constructor(PoolModifyLiquidityTest router_, PoolTester tester_, MockERC20 usdc) {
        router = router_;
        tester = tester_;
        usdc.approve(address(router_), type(uint256).max);
    }

    function run(PoolKey calldata key, int24 lower, int24 upper, int256 liquidity) external payable {
        router.modifyLiquidity{value: msg.value}(key, ModifyLiquidityParams(lower, upper, liquidity, 0), "");
        tester.reopen(PoolId.unwrap(key.toId()));
        router.modifyLiquidity(key, ModifyLiquidityParams(lower, upper, -liquidity, 0), "");
    }

    receive() external payable {}
}

/// @notice Runs the test while the PoolManager is already unlocked by someone else.
contract InsideUnlock is IUnlockCallback {
    IPoolManager immutable manager;
    PoolTester immutable tester;
    PoolTester.Report public report;

    constructor(IPoolManager manager_, PoolTester tester_) {
        manager = manager_;
        tester = tester_;
    }

    function run(bytes32 poolId) external {
        manager.unlock(abi.encode(poolId));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        report = tester.preview(abi.decode(data, (bytes32)));
        return "";
    }
}

contract PoolTesterTest is PlatformBase {
    using StateLibrary for IPoolManager;

    function _outcome(bytes32 poolId) internal returns (PoolTester.Outcome) {
        return tester.preview(poolId).outcome;
    }

    function _assertFails(bytes32 poolId, PoolTester.Outcome outcome, uint64 retryAt) internal {
        PoolTester.Report memory r = tester.preview(poolId);
        assertEq(uint256(r.outcome), uint256(outcome), "preview");
        assertEq(r.retryAt, retryAt, "retryAt");
        uint8 status = guard.statusOf(poolId);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PoolTester.TestFailed.selector, poolId, outcome, retryAt));
        tester.reopen(poolId);
        assertEq(guard.statusOf(poolId), status, "nothing was reopened");
    }

    function _assertPasses(bytes32 poolId) internal {
        assertEq(uint256(_outcome(poolId)), uint256(PoolTester.Outcome.Passed), "preview");
        vm.prank(bob);
        tester.reopen(poolId);
        assertEq(guard.statusOf(poolId), 0);
    }

    function _stablePool(uint24 fee) internal returns (bytes32 poolId) {
        poolId = openAs(alice, fee);
        deliver(poolId);
        skip(STABLE);
    }

    // --- what passes ---

    function test_ethOnlyPool_passes() public {
        bytes32 poolId = _stablePool(FEE);
        addEthOnly(alice, poolId, 0.001 ether);
        PoolTester.Report memory r = tester.preview(poolId);
        assertEq(r.lossBps, 10, "two fees of 0.05%");
        assertGt(r.ethOut, 0);
        _assertPasses(poolId);
    }

    function test_twoSidedPool_passes_andAnyoneMayReopen() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        PoolTester.Report memory r = tester.preview(poolId);
        vm.expectEmit(address(tester));
        emit PoolTester.PoolTested(poolId, bob, 1, FEE, r.ethOut, r.usdcBack, r.lossBps);
        vm.prank(bob);
        tester.reopen(poolId);
        assertEq(guard.statusOf(poolId), 0);
    }

    /// @dev The trial leaves nothing behind: no money, no price move, no fee growth, and it needs no funds.
    function test_trial_leavesNoTrace() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        PoolId id = PoolId.wrap(poolId);
        (uint160 priceBefore, int24 tickBefore,,) = manager.getSlot0(id);
        (uint256 growth0, uint256 growth1) = manager.getFeeGrowthGlobals(id);
        uint256 managerEth = address(manager).balance;
        uint256 managerUsdc = usdc.balanceOf(address(manager));
        tester.reopen(poolId);
        (uint160 priceAfter, int24 tickAfter,,) = manager.getSlot0(id);
        (uint256 after0, uint256 after1) = manager.getFeeGrowthGlobals(id);
        assertEq(priceAfter, priceBefore);
        assertEq(tickAfter, tickBefore);
        assertEq(after0, growth0);
        assertEq(after1, growth1);
        assertEq(address(manager).balance, managerEth);
        assertEq(usdc.balanceOf(address(manager)), managerUsdc);
        assertEq(address(tester).balance, 0);
        assertEq(usdc.balanceOf(address(tester)), 0);
    }

    /// @dev Two fees of exactly maxFee fit under maxLossBps; one step above maxFee does not pass.
    function test_feeLimit() public {
        bytes32 atLimit = _stablePool(MAX_FEE);
        addBothSides(alice, atLimit, 1e15);
        assertEq(tester.preview(atLimit).lossBps, 199, "1 - 0.99 * 0.99");
        _assertPasses(atLimit);

        bytes32 above = _stablePool(MAX_FEE + 1);
        addBothSides(alice, above, 1e15);
        _assertFails(above, PoolTester.Outcome.FeeTooHigh, 0);
    }

    // --- what fails ---

    function test_unknownPool_fails() public {
        _assertFails(keccak256("nobody"), PoolTester.Outcome.UnknownPool, 0);
    }

    function test_openPool_hasNothingToReopen() public {
        bytes32 poolId = openedPool(alice, FEE);
        _assertFails(poolId, PoolTester.Outcome.AlreadyOpen, 0);
    }

    function test_blockedPool_isForTheOperator() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        guard.report(poolId, 3, 1);
        skip(STABLE);
        _assertFails(poolId, PoolTester.Outcome.OperatorOnly, 0);
    }

    function test_emptyPool_fails() public {
        bytes32 poolId = _stablePool(FEE);
        _assertFails(poolId, PoolTester.Outcome.NoLiquidity, 0);
    }

    function test_poolWithTooLittleLiquidity_fails() public {
        bytes32 poolId = _stablePool(FEE);
        addEthOnly(alice, poolId, 0.0005 ether); // less ETH than 1 USDC buys
        _assertFails(poolId, PoolTester.Outcome.NoLiquidity, 0);
        addEthOnly(alice, poolId, 0.0002 ether);
        _assertPasses(poolId);
    }

    function test_usdcOnlyPool_fails() public {
        bytes32 poolId = _stablePool(FEE);
        PoolKey memory k = keyOf(poolId);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        int24 upper = floorTick(tick, k.tickSpacing);
        modify(alice, k, upper - 10 * k.tickSpacing, upper, 1e15);
        _assertFails(poolId, PoolTester.Outcome.NoLiquidity, 0);
    }

    function test_removedLiquidity_fails() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        assertEq(uint256(_outcome(poolId)), uint256(PoolTester.Outcome.Passed));
        PoolKey memory k = keyOf(poolId);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        int24 mid = floorTick(tick, k.tickSpacing);
        modify(alice, k, mid - 100 * k.tickSpacing, mid + 100 * k.tickSpacing, -1e15);
        _assertFails(poolId, PoolTester.Outcome.NoLiquidity, 0);
    }

    function test_protocolFee_countsAsLoss() public {
        bytes32 poolId = _stablePool(MAX_FEE);
        addBothSides(alice, poolId, 1e15);
        PoolKey memory k = keyOf(poolId);
        vm.prank(feeController);
        manager.setProtocolFee(k, (uint24(1000) << 12) | 1000); // 0.1% each way, the highest there is
        // Fee 1% + protocol 0.1% each way is still under 2.5%.
        assertEq(tester.preview(poolId).lossBps, 219);
        _assertPasses(poolId);
    }

    function test_lossLimit() public {
        bytes32 poolId = _stablePool(MAX_FEE);
        addBothSides(alice, poolId, 1e15);
        // Two fees of 1% lose 199 bps.
        PoolTester atTheLimit = new PoolTester(manager, hook, guard, MAX_FEE, TRIAL_USDC, 199, UNREPORTED_AFTER);
        assertEq(uint256(atTheLimit.preview(poolId).outcome), uint256(PoolTester.Outcome.Passed));
        PoolTester strict = new PoolTester(manager, hook, guard, MAX_FEE, TRIAL_USDC, 198, UNREPORTED_AFTER);
        PoolTester.Report memory r = strict.preview(poolId);
        assertEq(uint256(r.outcome), uint256(PoolTester.Outcome.LossTooHigh));
        assertEq(r.lossBps, 199);
        vm.expectRevert(
            abi.encodeWithSelector(PoolTester.TestFailed.selector, poolId, PoolTester.Outcome.LossTooHigh, 0)
        );
        strict.reopen(poolId);
    }

    // --- callbacks on their way, and the clock ---

    function test_beforeTheFirstReport_fails() public {
        bytes32 poolId = openAs(alice, FEE);
        addBothSides(alice, poolId, 1e15);
        skip(1 days);
        _assertFails(poolId, PoolTester.Outcome.NotReported, 0);
    }

    function test_clock_startsWhenTheCallbackArrives_notWhenThePoolChanges() public {
        bytes32 poolId = openAs(alice, FEE);
        addBothSides(alice, poolId, 1e15);
        skip(500); // a slow callback
        deliver(poolId);
        uint64 retryAt = uint64(block.timestamp) + STABLE;
        _assertFails(poolId, PoolTester.Outcome.NotStable, retryAt);
        vm.warp(retryAt - 1);
        _assertFails(poolId, PoolTester.Outcome.NotStable, retryAt);
        vm.warp(retryAt);
        _assertPasses(poolId);
    }

    /// @dev The overlap the task names: a change whose callback is still on its way when someone reopens.
    function test_changeWithItsCallbackOnTheWay_cannotBeReopened() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        setFeeAs(alice, poolId, FEE + 1);
        _assertFails(poolId, PoolTester.Outcome.NotReported, 0);
        skip(1 days);
        _assertFails(poolId, PoolTester.Outcome.NotReported, 0);
        deliver(poolId);
        _assertFails(poolId, PoolTester.Outcome.NotStable, uint64(block.timestamp) + STABLE);
        skip(STABLE);
        _assertPasses(poolId);
    }

    /// @dev Two changes, and the callbacks land in the wrong order.
    function test_callbacksOutOfOrder_thePoolStaysClosedUntilBothAreIn() public {
        bytes32 poolId = openedPool(alice, FEE);
        setFeeAs(alice, poolId, 100_000);
        setFeeAs(alice, poolId, FEE);
        guard.report(poolId, 2, 3); // the newest first
        skip(STABLE - 1);
        guard.report(poolId, 2, 2); // the older one, late
        _assertFails(poolId, PoolTester.Outcome.NotStable, uint64(block.timestamp) + STABLE);
        skip(STABLE);
        _assertPasses(poolId);
    }

    /// @dev Reopened, and the change lands in the same block: the guard still reads open, nothing trades.
    function test_changeRightAfterTheReopen() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        tester.reopen(poolId);
        setFeeAs(alice, poolId, 100_000);
        assertEq(guard.statusOf(poolId), 0);
        (bool open,,,) = swapper.isOpen(poolId);
        assertFalse(open);
        deliver(poolId);
        assertEq(guard.statusOf(poolId), 2);
        skip(STABLE);
        _assertFails(poolId, PoolTester.Outcome.FeeTooHigh, 0);
    }

    function test_puttingTheFeeBack_doesNotReopen() public {
        bytes32 poolId = openedPool(alice, FEE);
        setFeeAs(alice, poolId, 100_000);
        deliver(poolId);
        skip(1 hours);
        setFeeAs(alice, poolId, FEE);
        deliver(poolId);
        assertEq(hook.feeOf(poolId), FEE);
        assertEq(guard.statusOf(poolId), 2, "still narrowed");
        skip(1 hours);
        assertEq(guard.statusOf(poolId), 2, "time alone reopens nothing");
        _assertPasses(poolId);
    }

    /// @dev Changing back and forth never shortens the wait: each report restarts it.
    function testFuzz_everyReportRestartsTheClock(uint16[6] memory waits) public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        uint24 fee = FEE;
        for (uint256 i; i < waits.length; i++) {
            fee = fee == FEE ? FEE + 1 : FEE;
            setFeeAs(alice, poolId, fee);
            deliver(poolId);
            skip(bound(waits[i], 0, STABLE - 1));
            assertEq(uint256(_outcome(poolId)), uint256(PoolTester.Outcome.NotStable));
        }
        skip(STABLE);
        _assertPasses(poolId);
    }

    // --- a change Reactive missed ---

    function test_flagUnreported_narrowsAnOpenPoolAfterTheWait() public {
        bytes32 poolId = openedPool(alice, FEE);
        setFeeAs(alice, poolId, 100_000); // and no callback comes
        vm.expectRevert(abi.encodeWithSelector(PoolTester.NothingToFlag.selector, poolId));
        tester.flagUnreported(poolId);
        skip(UNREPORTED_AFTER - 1);
        vm.expectRevert(abi.encodeWithSelector(PoolTester.NothingToFlag.selector, poolId));
        tester.flagUnreported(poolId);
        skip(1);
        vm.prank(bob);
        tester.flagUnreported(poolId);
        assertEq(guard.statusOf(poolId), 2);
        assertEq(guard.markOf(poolId).reason, "unreported_change");
        vm.expectRevert(abi.encodeWithSelector(PoolTester.NothingToFlag.selector, poolId));
        tester.flagUnreported(poolId);
        skip(1 days);
        _assertFails(poolId, PoolTester.Outcome.NotReported, 0);
    }

    function test_flagUnreported_cannotCloseAPoolWhoseChangesAreReported() public {
        bytes32 poolId = openedPool(alice, FEE);
        skip(1 days);
        vm.expectRevert(abi.encodeWithSelector(PoolTester.NothingToFlag.selector, poolId));
        tester.flagUnreported(poolId);
        vm.expectRevert(abi.encodeWithSelector(PoolTester.NothingToFlag.selector, keccak256("nobody")));
        tester.flagUnreported(keccak256("nobody"));
    }

    /// @dev A pool opened before PoolReflex knew its guard: closed until its owner changes the fee once more.
    function test_lostReport_isHealedByTheNextChange() public {
        bytes32 poolId = openAs(alice, FEE); // never reported
        addBothSides(alice, poolId, 1e15);
        skip(1 days);
        _assertFails(poolId, PoolTester.Outcome.NotReported, 0);
        setFeeAs(alice, poolId, FEE + 1);
        deliver(poolId);
        skip(STABLE);
        _assertPasses(poolId);
    }

    // --- passing the test without a healthy pool ---

    /// @dev Remaining risk, kept on record: the test is a moment. Liquidity can come and go around it in one
    ///      transaction. What it cannot do is cost a trader anything: the swap reverts.
    function test_justInTimeLiquidity_passes_butNobodyTradesIntoAnEmptyPool() public {
        bytes32 poolId = _stablePool(FEE);
        JustInTime jit = new JustInTime(modifyLiquidityRouter, tester, usdc);
        usdc.mint(address(jit), 20_000e6);
        PoolKey memory k = keyOf(poolId);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        int24 mid = floorTick(tick, k.tickSpacing);
        jit.run{value: 10 ether}(k, mid - 100 * k.tickSpacing, mid + 100 * k.tickSpacing, 1e15);
        assertEq(guard.statusOf(poolId), 0, "it passed");
        assertEq(manager.getLiquidity(PoolId.wrap(poolId)), 0, "and is empty");

        uint256 before = alice.balance;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PartialFill.selector, 0, 0.01 ether));
        swapper.swapExactIn{value: 0.01 ether}(k, true, 0.01 ether, 1, block.timestamp);
        assertEq(alice.balance, before);
    }

    /// @dev Remaining risk, kept on record: the trial runs at whatever price the pool is pushed to. Pushing the price
    ///      and back passes the test; it does not change what a trader gets at their own minimum.
    function test_pushedPrice_passes_butTheMinimumStillHolds() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e14);
        PoolKey memory k = keyOf(poolId);
        uint256 fair = _quoteEthIn(k, 0.01 ether);

        vm.startPrank(bob);
        usdc.approve(address(swapRouter), type(uint256).max);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        swapRouter.swap(
            k,
            SwapParams(false, -int256(500_000e6), TickMath.getSqrtPriceAtTick(tick + 3000)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        tester.reopen(poolId);
        vm.stopPrank();
        assertEq(guard.statusOf(poolId), 0, "it passed at the pushed price");

        // The price is up, so the trader gets more USDC for ETH, never less than their minimum.
        vm.prank(alice);
        assertGe(swapper.swapExactIn{value: 0.01 ether}(k, true, 0.01 ether, uint128(fair), block.timestamp), fair);
        // Pushed the other way, the minimum refuses.
        vm.startPrank(bob);
        swapRouter.swap{value: 90 ether}(
            k,
            SwapParams(true, -90 ether, TickMath.getSqrtPriceAtTick(tick - 3000)),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        vm.stopPrank();
        vm.prank(alice);
        vm.expectPartialRevert(GuardedSwap.TooLittleReceived.selector);
        swapper.swapExactIn{value: 0.01 ether}(k, true, 0.01 ether, uint128(fair), block.timestamp);
    }

    /// @dev A pool with liquidity far away and none near the price passes on that far liquidity.
    function test_farLiquidity_isTestedAtItsOwnPrice() public {
        bytes32 poolId = _stablePool(FEE);
        PoolKey memory k = keyOf(poolId);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        int24 lower = floorTick(tick, k.tickSpacing) + 500 * k.tickSpacing; // 20 times the price
        modify(alice, k, lower, lower + 10 * k.tickSpacing, 1e15);
        _assertPasses(poolId);
        // A trader asking for a fair amount of ETH for USDC is refused, not overcharged.
        vm.startPrank(bob);
        usdc.approve(address(swapper), 10e6);
        vm.expectPartialRevert(GuardedSwap.TooLittleReceived.selector);
        swapper.swapExactIn(k, false, 10e6, 0.005 ether, block.timestamp);
        vm.stopPrank();
    }

    // --- the trial cannot be faked or misused ---

    function test_insideSomeoneElsesUnlock_fails() public {
        bytes32 poolId = _stablePool(FEE);
        addBothSides(alice, poolId, 1e15);
        InsideUnlock inside = new InsideUnlock(manager, tester);
        inside.run(poolId);
        (PoolTester.Outcome outcome,,,,,,,,) = inside.report();
        assertEq(uint256(outcome), uint256(PoolTester.Outcome.TrialFailed));
        _assertPasses(poolId);
    }

    function test_unlockCallback_onlyThePoolManager() public {
        vm.expectRevert(ImmutableState.NotPoolManager.selector);
        tester.unlockCallback("");
    }

    /// @dev With any gas limit, `reopen` reopens only when the trial really passed.
    function testFuzz_lowGas_neverReopensAnEmptyPool(uint256 gasLimit) public {
        bytes32 poolId = _stablePool(FEE);
        gasLimit = bound(gasLimit, 30_000, 2_000_000);
        (bool ok,) = address(tester).call{gas: gasLimit}(abi.encodeCall(PoolTester.reopen, (poolId)));
        assertFalse(ok);
        assertEq(guard.statusOf(poolId), 2);
    }

    function test_guardRefusesAnotherTester() public {
        PoolTester lax = new PoolTester(manager, hook, guard, 1_000_000, TRIAL_USDC, 10_000, 0);
        bytes32 poolId = _stablePool(100_000);
        addBothSides(alice, poolId, 1e15);
        vm.expectRevert(PoolMarks.NotTester.selector);
        lax.reopen(poolId);
        assertEq(guard.statusOf(poolId), 2);
    }

    function _quoteEthIn(PoolKey memory k, uint256 amountIn) internal returns (uint256 out) {
        uint256 snapshot = vm.snapshotState();
        uint256 before = usdc.balanceOf(bob);
        vm.prank(bob);
        swapRouter.swap{value: amountIn}(
            k,
            SwapParams(true, -int256(amountIn), TickMath.MIN_SQRT_PRICE + 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
        out = usdc.balanceOf(bob) - before;
        vm.revertToState(snapshot);
    }
}
