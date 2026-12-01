// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PlatformBase} from "./PlatformBase.sol";
import {PoolTester} from "../../src/platform/PoolTester.sol";

contract PoolTesterTest is PlatformBase {
    function test_ethOnlyPool_passes() public {
        bytes32 poolId = openAs(alice, FEE);
        addEthOnly(alice, poolId, 0.001 ether);
        deliver(poolId);
        skip(STABLE);
        PoolTester.Report memory r = tester.preview(poolId);
        emit log_named_uint("outcome", uint256(r.outcome));
        emit log_named_uint("lossBps", r.lossBps);
        assertEq(uint256(r.outcome), uint256(PoolTester.Outcome.Passed));
        vm.prank(bob);
        tester.reopen(poolId);
        assertEq(guard.statusOf(poolId), 0);
    }

    function test_emptyPool_doesNotPass() public {
        bytes32 poolId = openAs(alice, FEE);
        deliver(poolId);
        skip(STABLE);
        assertEq(uint256(tester.preview(poolId).outcome), uint256(PoolTester.Outcome.NoLiquidity));
    }
}
