// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {ImmutableState} from "v4-periphery/src/base/ImmutableState.sol";
import {ReentrancyLock} from "v4-periphery/src/base/ReentrancyLock.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {PlatformBase} from "./PlatformBase.sol";
import {GuardedSwap} from "../../src/platform/GuardedSwap.sol";
import {OpenFeeHook} from "../../src/platform/OpenFeeHook.sol";

/// @notice Swaps USDC for ETH and, when the ETH arrives, tries to swap again.
contract ReentrantTrader {
    GuardedSwap immutable swapper;
    PoolKey key;
    bytes public result;
    bool public entered;

    constructor(GuardedSwap swapper_, PoolKey memory key_, MockERC20 usdc) {
        swapper = swapper_;
        key = key_;
        usdc.approve(address(swapper_), type(uint256).max);
    }

    function run(uint128 amountIn) external {
        swapper.swapExactIn(key, false, amountIn, 1, block.timestamp);
    }

    receive() external payable {
        if (entered) return;
        entered = true;
        (, result) =
            address(swapper).call(abi.encodeCall(GuardedSwap.swapExactIn, (key, false, 1e6, 1, block.timestamp)));
    }
}

/// @notice Cannot receive ETH.
contract NoEther {
    function run(GuardedSwap swapper, PoolKey calldata key, MockERC20 usdc, uint128 amountIn) external {
        usdc.approve(address(swapper), amountIn);
        swapper.swapExactIn(key, false, amountIn, 1, block.timestamp);
    }
}

contract GuardedSwapTest is PlatformBase {
    bytes32 internal poolId;
    PoolKey internal k;

    function setUp() public override {
        super.setUp();
        poolId = openedPool(alice, FEE);
        k = keyOf(poolId);
    }

    function _swapEth(address who, uint128 amountIn, uint128 minOut) internal returns (uint256) {
        vm.prank(who);
        return swapper.swapExactIn{value: amountIn}(k, true, amountIn, minOut, block.timestamp);
    }

    function _swapUsdc(address who, uint128 amountIn, uint128 minOut) internal returns (uint256) {
        vm.startPrank(who);
        usdc.approve(address(swapper), amountIn);
        uint256 out = swapper.swapExactIn(k, false, amountIn, minOut, block.timestamp);
        vm.stopPrank();
        return out;
    }

    function _assertHoldsNothing() internal view {
        assertEq(address(swapper).balance, 0);
        assertEq(usdc.balanceOf(address(swapper)), 0);
        assertEq(manager.balanceOf(address(swapper), 0), 0);
        assertEq(manager.balanceOf(address(swapper), uint160(address(usdc))), 0);
    }

    // --- swaps ---

    function test_ethIn_paysTheCaller() public {
        uint256 eth = bob.balance;
        uint256 usd = usdc.balanceOf(bob);
        vm.expectEmit(true, true, false, false, address(swapper));
        emit GuardedSwap.Swapped(poolId, bob, true, 0.01 ether, 0);
        uint256 out = _swapEth(bob, 0.01 ether, 1);
        assertEq(bob.balance, eth - 0.01 ether);
        assertEq(usdc.balanceOf(bob), usd + out);
        assertApproxEqRel(out, 16.5e6, 0.01e18);
        _assertHoldsNothing();
    }

    function test_usdcIn_paysTheCaller_andUsesExactlyTheAllowance() public {
        uint256 eth = bob.balance;
        uint256 usd = usdc.balanceOf(bob);
        uint256 out = _swapUsdc(bob, 16e6, 1);
        assertEq(bob.balance, eth + out);
        assertEq(usdc.balanceOf(bob), usd - 16e6);
        assertEq(usdc.allowance(bob, address(swapper)), 0);
        assertApproxEqRel(out, 0.0097 ether, 0.01e18);
        _assertHoldsNothing();
    }

    function test_smallCapPool_trades() public {
        // Only narrowed and blocked stop a swap.
        guard.report(poolId, 1, 1);
        assertEq(guard.statusOf(poolId), 1);
        assertGt(_swapEth(bob, 0.01 ether, 1), 0);
    }

    function testFuzz_swaps_keepNothingAndConserve(uint128 amountIn, bool zeroForOne) public {
        uint256 eth = bob.balance;
        uint256 usd = usdc.balanceOf(bob);
        if (zeroForOne) {
            amountIn = uint128(bound(amountIn, 1e12, 5 ether));
            uint256 out = _swapEth(bob, amountIn, 1);
            assertEq(bob.balance, eth - amountIn);
            assertEq(usdc.balanceOf(bob), usd + out);
        } else {
            amountIn = uint128(bound(amountIn, 1e4, 5_000e6));
            uint256 out = _swapUsdc(bob, amountIn, 1);
            assertEq(usdc.balanceOf(bob), usd - amountIn);
            assertEq(bob.balance, eth + out);
        }
        _assertHoldsNothing();
    }

    // --- the guard, in the swap's own transaction ---

    function test_narrowedPool_reverts_withPoolAndStatus() public {
        setFeeAs(alice, poolId, 100_000);
        deliver(poolId);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolNotOpen.selector, poolId, 2));
        _swapEth(bob, 0.01 ether, 1);
        vm.startPrank(bob);
        usdc.approve(address(swapper), 1e6);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolNotOpen.selector, poolId, 2));
        swapper.swapExactIn(k, false, 1e6, 1, block.timestamp);
        vm.stopPrank();
        (bool open, uint8 status, uint64 change, uint64 reported) = swapper.isOpen(poolId);
        assertFalse(open);
        assertEq(status, 2);
        assertEq(change, 2);
        assertEq(reported, 2);
    }

    function test_blockedPool_reverts() public {
        guard.report(poolId, 3, 1);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolNotOpen.selector, poolId, 3));
        _swapEth(bob, 0.01 ether, 1);
    }

    function test_newPool_revertsBeforeAnyReport() public {
        bytes32 fresh = openAs(alice, FEE);
        addBothSides(alice, fresh, 1e15);
        PoolKey memory key_ = keyOf(fresh);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolNotOpen.selector, fresh, 2));
        swapper.swapExactIn{value: 1 ether}(key_, true, 1 ether, 1, block.timestamp);
    }

    /// @dev The second between a change and its mark: the pool still reads open, and the swap still reverts.
    function test_changeWhoseMarkIsOnItsWay_reverts() public {
        setFeeAs(alice, poolId, 100_000);
        assertEq(guard.statusOf(poolId), 0);
        (bool open, uint8 status,,) = swapper.isOpen(poolId);
        assertFalse(open);
        assertEq(status, 0);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolChangeNotReported.selector, poolId, 2, 1));
        _swapEth(bob, 0.01 ether, 1);
    }

    /// @dev Put back in the same block: the fee is what the trader saw, the pool is still refused.
    function test_feePutBackAtOnce_stillReverts() public {
        setFeeAs(alice, poolId, 100_000);
        setFeeAs(alice, poolId, FEE);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolChangeNotReported.selector, poolId, 3, 1));
        _swapEth(bob, 0.01 ether, 1);
    }

    /// @dev The operator's emergency reopen does not get around an unreported change.
    function test_operatorReopen_doesNotOpenAnUnreportedChange() public {
        setFeeAs(alice, poolId, 100_000);
        deliver(poolId);
        setFeeAs(alice, poolId, 200_000);
        vm.prank(operator);
        guard.reopen(poolId);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolChangeNotReported.selector, poolId, 3, 2));
        _swapEth(bob, 0.01 ether, 1);
    }

    // --- keys ---

    function test_keyOfAnotherHookOrFee_isUnknown() public {
        PoolKey memory bad = k;
        bad.hooks = IHooks(address(0));
        _expectUnknown(bad);
        bad = k;
        bad.fee = 500;
        _expectUnknown(bad);
        bad = k;
        bad.tickSpacing = 10;
        _expectUnknown(bad);
        bad = k;
        bad.currency1 = Currency.wrap(address(new MockERC20("EVIL", "EVIL", 6)));
        _expectUnknown(bad);
    }

    /// @dev Another hook of the same code, with a real pool: not this platform's pool.
    function test_poolOfASecondHook_isUnknown() public {
        OpenFeeHook other = deployHook(address((uint160(0x5555) << 144) | HOOK_FLAGS));
        vm.prank(alice);
        (bytes32 otherId,) = other.openPool{value: WATCH_FEE}(TickMath.getSqrtPriceAtTick(START_TICK), FEE);
        PoolKey memory key_ = other.keyOf(otherId);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.UnknownPool.selector, otherId));
        swapper.swapExactIn{value: 1 ether}(key_, true, 1 ether, 1, block.timestamp);
    }

    function _expectUnknown(PoolKey memory bad) internal {
        bytes32 id = PoolId.unwrap(bad.toId());
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.UnknownPool.selector, id));
        swapper.swapExactIn{value: 1 ether}(bad, true, 1 ether, 1, block.timestamp);
    }

    // --- limits the trader sets ---

    function test_minOut() public {
        uint256 snapshot = vm.snapshotState();
        uint256 out = _swapEth(bob, 0.01 ether, 1);
        vm.revertToState(snapshot);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.TooLittleReceived.selector, out + 1, out));
        _swapEth(bob, 0.01 ether, uint128(out + 1));
        assertEq(_swapEth(bob, 0.01 ether, uint128(out)), out);
    }

    function test_deadline_minOutZero_amounts_values() public {
        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.Expired.selector, block.timestamp - 1));
        swapper.swapExactIn{value: 1 ether}(k, true, 1 ether, 1, block.timestamp - 1);
        vm.expectRevert(GuardedSwap.ZeroMinOut.selector);
        swapper.swapExactIn{value: 1 ether}(k, true, 1 ether, 0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.InvalidAmount.selector, 0));
        swapper.swapExactIn(k, true, 0, 1, block.timestamp);
        uint128 tooBig = uint128(type(int128).max) + 1;
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.InvalidAmount.selector, tooBig));
        swapper.swapExactIn(k, false, tooBig, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.WrongValue.selector, 1 ether - 1, 1 ether));
        swapper.swapExactIn{value: 1 ether - 1}(k, true, 1 ether, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.WrongValue.selector, 1, 0));
        swapper.swapExactIn{value: 1}(k, false, 1e6, 1, block.timestamp);
        vm.stopPrank();
    }

    function test_partialFill_reverts() public {
        // 1e15 liquidity over +-100 spacings holds about 6.4 ETH worth each way.
        vm.deal(bob, 10_000 ether);
        vm.prank(bob);
        vm.expectPartialRevert(GuardedSwap.PartialFill.selector);
        swapper.swapExactIn{value: 9_000 ether}(k, true, 9_000 ether, 1, block.timestamp);
        assertEq(bob.balance, 10_000 ether);
    }

    // --- other people's money ---

    /// @dev An allowance to GuardedSwap can be spent by its owner only.
    function testFuzz_allowances_areSpentByTheirOwnerOnly(address thief, uint128 amountIn) public {
        vm.assume(thief != bob && thief != alice && thief != address(manager) && thief.code.length == 0);
        vm.assume(uint160(thief) > 0xffff && thief != address(usdc));
        amountIn = uint128(bound(amountIn, 1e4, 1_000e6));
        vm.prank(bob);
        usdc.approve(address(swapper), type(uint256).max);
        uint256 usd = usdc.balanceOf(bob);
        vm.assume(usdc.balanceOf(thief) == 0);
        vm.prank(thief);
        vm.expectRevert();
        swapper.swapExactIn(k, false, amountIn, 1, block.timestamp);
        assertEq(usdc.balanceOf(bob), usd);
    }

    function test_unlockCallback_onlyThePoolManager_evenWithSomeoneElsesAddress() public {
        vm.prank(bob);
        usdc.approve(address(swapper), type(uint256).max);
        vm.prank(alice);
        vm.expectRevert(ImmutableState.NotPoolManager.selector);
        swapper.unlockCallback(abi.encode(k, false, uint128(1e6), bob));
    }

    function test_reentry_isRefused() public {
        ReentrantTrader trader = new ReentrantTrader(swapper, k, usdc);
        usdc.mint(address(trader), 100e6);
        trader.run(10e6);
        assertTrue(trader.entered());
        assertEq(trader.result(), abi.encodeWithSelector(ReentrancyLock.ContractLocked.selector));
        assertEq(usdc.balanceOf(address(trader)), 90e6, "only one swap ran");
        _assertHoldsNothing();
    }

    function test_traderThatCannotReceiveEth_reverts() public {
        NoEther trader = new NoEther();
        usdc.mint(address(trader), 10e6);
        vm.expectRevert();
        trader.run(swapper, k, usdc, 10e6);
        assertEq(usdc.balanceOf(address(trader)), 10e6);
    }

    function test_plainEth_isRefused() public {
        vm.prank(bob);
        (bool ok,) = address(swapper).call{value: 1 ether}("");
        assertFalse(ok);
    }

    /// @dev Money forced in (selfdestruct, a direct token transfer) is not used for anyone's swap.
    function test_strayMoney_paysForNobody() public {
        vm.deal(address(swapper), 1 ether);
        usdc.mint(address(swapper), 1_000e6);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.WrongValue.selector, 0, 1 ether));
        swapper.swapExactIn(k, true, 1 ether, 1, block.timestamp);
        address poor = makeAddr("poor");
        vm.prank(poor);
        vm.expectRevert();
        swapper.swapExactIn(k, false, 1e6, 1, block.timestamp);
        assertEq(address(swapper).balance, 1 ether);
        assertEq(usdc.balanceOf(address(swapper)), 1_000e6);
    }

    /// @dev A sync left over from earlier in the same transaction does not break an ETH swap.
    function test_leftoverSync_doesNotMatter() public {
        manager.sync(Currency.wrap(address(usdc)));
        assertGt(_swapEth(bob, 0.01 ether, 1), 0);
    }
}
