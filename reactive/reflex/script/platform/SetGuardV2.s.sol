// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";

import {PoolReflexV2} from "../../src/platform/PoolReflexV2.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice Step 4 of 4, on Reactive Lasna (1 transaction): points PoolReflexV2 at PoolGuardV2, once. From here every
///         change of every pool on the hook is marked.
/// @dev REFLEX=.. GUARD=.. forge script script/platform/SetGuardV2.s.sol --rpc-url lasna --broadcast
///      Safe to run again: a guard already set is checked, not set again.
contract SetGuardV2 is PlatformConfig {
    function run() external {
        set(PoolReflexV2(payable(vm.envAddress("REFLEX"))), vm.envAddress("GUARD"));
    }

    function set(PoolReflexV2 reflex, address guard) public {
        _requireChain(LASNA);
        if (reflex.guard() == address(0)) {
            _start();
            reflex.setGuard(guard);
            vm.stopBroadcast();
        }
        require(reflex.guard() == guard, "REFLEX already points at another guard");
        console.log("REFLEX.guard=%s", reflex.guard());
    }
}
