// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlatformBase} from "./PlatformBase.sol";
import {OpenFeeHook} from "../../src/platform/OpenFeeHook.sol";
import {ICallbackProxy, ILreactFaucet, WatchTank} from "../../src/platform/WatchTank.sol";

contract WatchTankTest is PlatformBase {
    uint256 internal constant TO_GUARD = REFILL_AT * 500 / 10_000;
    uint256 internal constant TO_REFLEX = REFILL_AT - TO_GUARD;

    function _opens(uint256 count) internal {
        for (uint256 i; i < count; i++) {
            openAs(alice, FEE);
        }
    }

    function test_feesWait_thenTopUpBothInTheSameTransaction() public {
        _opens(4);
        assertEq(address(tank).balance, 4 * WATCH_FEE);
        assertEq(faucet.requested(reflex), 0);

        vm.expectEmit(address(tank));
        emit WatchTank.ToppedUp(TO_GUARD, TO_REFLEX);
        _opens(1);
        assertEq(address(tank).balance, 0);
        assertEq(proxy.reserves(address(guard)), TO_GUARD);
        assertEq(faucet.requested(reflex), TO_REFLEX);
    }

    function test_topUp_anyoneAnyTime() public {
        _opens(1);
        vm.prank(bob);
        (uint256 toGuard, uint256 toReflex) = tank.topUp();
        assertEq(toGuard + toReflex, WATCH_FEE);
        assertEq(address(tank).balance, 0);
        vm.expectRevert(WatchTank.NothingToSend.selector);
        tank.topUp();
    }

    /// @dev Tightening comes first: the faucet or the proxy failing never stops a change, and loses no money.
    function test_refusals_neverStopAChange_andTheMoneyWaits() public {
        faucet.setRefusing(true);
        _opens(4);
        vm.expectEmit(address(tank));
        emit WatchTank.TopUpRefused(reflex, TO_REFLEX);
        _opens(1);
        assertEq(hook.poolCount(), 5);
        assertEq(address(tank).balance, TO_REFLEX);
        assertEq(proxy.reserves(address(guard)), TO_GUARD);

        proxy.setRefusing(true);
        _opens(5);
        assertEq(hook.poolCount(), 10);
        assertEq(address(tank).balance, TO_REFLEX + 5 * WATCH_FEE);

        faucet.setRefusing(false);
        proxy.setRefusing(false);
        tank.topUp();
        assertEq(address(tank).balance, 0);
        assertEq(proxy.reserves(address(guard)) + faucet.requested(reflex), 10 * WATCH_FEE);
    }

    function test_aTargetThatBurnsItsGas_neverStopsAChange() public {
        faucet.setBurning(1_000_000);
        _opens(5);
        assertEq(hook.poolCount(), 5);
        assertEq(address(tank).balance, TO_REFLEX);
        assertEq(proxy.reserves(address(guard)), TO_GUARD);
    }

    /// @dev With too little gas a due top-up reverts the change instead of failing quietly, whatever the gas limit.
    function testFuzz_lowGas_changesNothingOrTopsUp(uint256 gasLimit) public {
        _opens(4);
        gasLimit = bound(gasLimit, 100_000, 1_500_000);
        vm.prank(alice);
        (bool ok,) = address(hook).call{value: WATCH_FEE, gas: gasLimit}(
            abi.encodeCall(OpenFeeHook.openPool, (SQRT_PRICE_1_1, FEE))
        );
        if (ok) {
            assertEq(hook.poolCount(), 5);
            assertEq(proxy.reserves(address(guard)), TO_GUARD, "the guard got its share");
            assertEq(faucet.requested(reflex), TO_REFLEX, "the reflex got its share");
        } else {
            assertEq(hook.poolCount(), 4);
            assertEq(address(tank).balance, 4 * WATCH_FEE);
        }
    }

    /// @dev A target that refuses cheaply on low gas would let a gas estimate pick the cheapest call, the one where
    ///      the top-up quietly fails. Such a call reverts instead.
    function testFuzz_lowGas_cannotMakeATargetRefuseQuietly(uint256 gasLimit) public {
        faucet.setMinGas(100_000);
        _opens(4);
        gasLimit = bound(gasLimit, 100_000, 1_000_000);
        vm.prank(alice);
        (bool ok,) = address(hook).call{value: WATCH_FEE, gas: gasLimit}(
            abi.encodeCall(OpenFeeHook.openPool, (SQRT_PRICE_1_1, FEE))
        );
        if (ok) {
            assertEq(faucet.requested(reflex), TO_REFLEX, "the reflex got its share");
            assertEq(address(tank).balance, 0);
        } else {
            assertEq(hook.poolCount(), 4);
        }
    }

    function test_donations_countTowardsTheWatch() public {
        vm.prank(bob);
        (bool ok,) = address(tank).call{value: 1 ether}("");
        assertTrue(ok);
        _opens(1);
        assertEq(address(tank).balance, 0);
        assertEq(proxy.reserves(address(guard)) + faucet.requested(reflex), 1 ether + WATCH_FEE);
    }

    /// @dev Any number of changes pays in exactly its fees and never blocks the next one.
    function testFuzz_manyChanges_conserveTheMoney(uint8 changes, bool faucetDown, bool proxyDown) public {
        bytes32 mine = openAs(alice, FEE);
        faucet.setRefusing(faucetDown);
        proxy.setRefusing(proxyDown);
        for (uint256 i; i < changes; i++) {
            setFeeAs(alice, mine, uint24(1_000 + i));
        }
        assertEq(
            address(tank).balance + proxy.reserves(address(guard)) + faucet.requested(reflex),
            (uint256(changes) + 1) * WATCH_FEE
        );
        // Somebody else's pool still changes and is still reported.
        bytes32 theirs = openAs(bob, FEE);
        deliver(theirs);
        assertEq(guard.markOf(theirs).change, 1);
    }

    // --- targets ---

    function test_setTargets_onceByTheOwner() public {
        WatchTank fresh = new WatchTank(proxy, faucet, operator, REFILL_AT);
        vm.prank(bob);
        vm.expectRevert(WatchTank.NotOwner.selector);
        fresh.setTargets(bob, bob);
        vm.startPrank(operator);
        vm.expectRevert(WatchTank.ZeroAddress.selector);
        fresh.setTargets(address(0), reflex);
        vm.expectRevert(WatchTank.ZeroAddress.selector);
        fresh.setTargets(address(guard), address(0));
        vm.expectEmit(address(fresh));
        emit WatchTank.TargetsSet(address(guard), reflex);
        fresh.setTargets(address(guard), reflex);
        vm.expectRevert(WatchTank.TargetsAlreadySet.selector);
        fresh.setTargets(bob, bob);
        vm.stopPrank();
        assertEq(fresh.guard(), address(guard));
        assertEq(fresh.reflex(), reflex);
    }

    /// @dev Fees paid before the targets are set wait in the tank, and nobody can send them anywhere else.
    function test_beforeTargets_feesWait() public {
        WatchTank fresh = new WatchTank(proxy, faucet, operator, REFILL_AT);
        fresh.deposit{value: 2 ether}();
        assertEq(address(fresh).balance, 2 ether);
        vm.expectRevert(WatchTank.TargetsNotSet.selector);
        fresh.topUp();
        vm.prank(operator);
        fresh.setTargets(address(guard), reflex);
        fresh.topUp();
        assertEq(proxy.reserves(address(guard)), 0.1 ether);
        assertEq(faucet.requested(reflex), 1.9 ether);
    }

    function test_constructor_rejectsZeroAddresses() public {
        vm.expectRevert(WatchTank.ZeroAddress.selector);
        new WatchTank(ICallbackProxy(address(0)), faucet, operator, REFILL_AT);
        vm.expectRevert(WatchTank.ZeroAddress.selector);
        new WatchTank(proxy, ILreactFaucet(address(0)), operator, REFILL_AT);
        vm.expectRevert(WatchTank.ZeroAddress.selector);
        new WatchTank(proxy, faucet, address(0), REFILL_AT);
    }

    function test_health() public {
        _opens(6);
        vm.deal(address(guard), 0.3 ether);
        proxy.setDebt(address(guard), 7);
        (uint256 inTank, uint256 balance, uint256 reserves, uint256 debt) = tank.health();
        assertEq(inTank, WATCH_FEE);
        assertEq(balance, 0.3 ether);
        assertEq(reserves, TO_GUARD);
        assertEq(debt, 7);
    }
}
