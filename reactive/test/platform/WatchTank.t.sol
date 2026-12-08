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

    // --- the gas a deposit needs does not depend on the tank ---

    function _openCall() internal view returns (bytes memory) {
        return abi.encodeCall(OpenFeeHook.openPool, (SQRT_PRICE_1_1, FEE));
    }

    /// @dev The least gas an openPool succeeds with, as a wallet's estimate finds it.
    function _leastGas() internal returns (uint256 hi) {
        uint256 lo = 100_000;
        hi = 2_000_000;
        while (hi - lo > 1_000) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(alice);
            (bool ok,) = address(hook).call{value: WATCH_FEE, gas: mid}(_openCall());
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
    }

    /// @dev Alice estimates while nothing is due. Then Bob's deposits make the tank due before Alice's lands: Alice's
    ///      deposit tops up with the gas Alice's wallet estimated, instead of failing.
    function test_aDepositThatBecomesDue_needsNoMoreGas() public {
        _opens(1);
        uint256 estimated = _leastGas();
        vm.prank(bob);
        (bool donated,) = address(tank).call{value: REFILL_AT}("");
        assertTrue(donated);
        vm.prank(alice);
        (bool ok,) = address(hook).call{value: WATCH_FEE, gas: estimated}(_openCall());
        assertTrue(ok, "the estimate covers the top-up");
        assertEq(address(tank).balance, 0);
        assertEq(hook.poolCount(), 2);
    }

    function test_lowGas_revertsWhetherOrNotATopUpIsDue() public {
        vm.expectRevert(WatchTank.NeedMoreGas.selector);
        tank.deposit{value: 1, gas: 300_000}();
    }

    /// @dev TOP_UP_GAS covers the worst top-up: both targets use every gas they get and refuse.
    function test_topUpGas_coversTwoTargetsThatBurnEverything() public {
        proxy.setBurning(1_000_000);
        faucet.setBurning(1_000_000);
        _opens(4);
        vm.expectEmit(address(tank));
        emit WatchTank.ToppedUp(0, 0);
        vm.prank(alice);
        // 2,000 for the call's own entry: what is left at the check is TOP_UP_GAS, to the gas.
        (bool ok,) =
            address(tank).call{value: WATCH_FEE, gas: tank.TOP_UP_GAS() + 2_000}(abi.encodeCall(WatchTank.deposit, ()));
        assertTrue(ok, "a deposit never runs out of gas on the top-up");
        assertEq(tank.heldForGuard(), TO_GUARD);
        assertEq(tank.heldForReflex(), TO_REFLEX);
        assertEq(address(tank).balance, REFILL_AT);
    }

    // --- shares ---

    /// @dev A refused share waits for its own target: it is not split again, so PoolGuard keeps exactly 5%.
    function test_heldShares_areNotSplitAgain() public {
        proxy.setRefusing(true);
        _opens(5);
        assertEq(tank.heldForGuard(), TO_GUARD);
        assertEq(tank.heldForReflex(), 0);
        faucet.setRefusing(true);
        _opens(5);
        assertEq(tank.heldForGuard(), 2 * TO_GUARD);
        assertEq(tank.heldForReflex(), TO_REFLEX);
        proxy.setRefusing(false);
        faucet.setRefusing(false);
        _opens(1);
        assertEq(address(tank).balance, 0);
        assertEq(proxy.reserves(address(guard)), 11 * WATCH_FEE * 500 / 10_000);
        assertEq(faucet.requested(reflex), 11 * WATCH_FEE - 11 * WATCH_FEE * 500 / 10_000);
    }

    /// @dev The faucet keeps anything above its cap (1 ETH on Base Sepolia) without giving lREACT: the rest waits for
    ///      the next top-up.
    function test_faucetCap_restWaitsForTheReflex() public {
        assertEq(tank.MAX_FAUCET_REQUEST(), 1 ether);
        vm.deal(bob, 20 ether);
        vm.prank(bob);
        (bool ok,) = address(tank).call{value: 2.4 ether}("");
        assertTrue(ok);
        _opens(1);
        uint256 total = 2.4 ether + WATCH_FEE;
        assertEq(faucet.requested(reflex), 1 ether);
        assertEq(tank.heldForReflex(), total - total * 500 / 10_000 - 1 ether);
        assertEq(proxy.reserves(address(guard)), total * 500 / 10_000);
        assertEq(address(tank).balance, tank.heldForReflex(), "what waits is the tank's whole balance");

        _opens(1); // another 1 ETH leaves: the cap is per request
        assertEq(faucet.requested(reflex), 2 ether);
        _opens(1);
        uint256 all = 2.4 ether + 3 * WATCH_FEE;
        assertEq(address(tank).balance, 0);
        assertEq(faucet.requested(reflex) + proxy.reserves(address(guard)), all);
        assertEq(proxy.reserves(address(guard)), all * 500 / 10_000);
    }

    /// @dev A target that calls back into topUp fails, and only its own share waits. The mock re-enters once per call,
    ///      and the revert undoes its flag, so it re-enters on every try until the test turns it off.
    function test_topUp_cannotBeReentered() public {
        proxy.setReenter(tank);
        _opens(5);
        assertEq(tank.heldForGuard(), TO_GUARD);
        assertEq(tank.heldForReflex(), 0);
        assertEq(faucet.requested(reflex), TO_REFLEX);
        assertEq(address(tank).balance, TO_GUARD);
        _opens(1); // nothing is due: the tank stays usable
        proxy.setReenter(WatchTank(payable(0)));
        tank.topUp();
        assertEq(proxy.reserves(address(guard)), 6 * WATCH_FEE * 500 / 10_000);
        assertEq(address(tank).balance, 0);
        _opens(5); // and so do the changes after it
        assertEq(hook.poolCount(), 11);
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
        assertEq(faucet.requested(reflex), 1 ether, "one request carries the faucet's cap");
        assertEq(fresh.heldForReflex(), 0.9 ether);
        fresh.topUp();
        assertEq(faucet.requested(reflex), 1.9 ether);
        assertEq(proxy.reserves(address(guard)), 0.1 ether, "held money is not split again");
        assertEq(address(fresh).balance, 0);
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
