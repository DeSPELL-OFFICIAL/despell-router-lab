// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";

import {PoolReflexV2} from "../../src/platform/PoolReflexV2.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice Step 2 of 4, on Reactive Lasna (1 transaction): PoolReflexV2, funded with lREACT. Its constructor
///         subscribes to every `FeeUpdated` of the hook on Base Sepolia.
/// @dev HOOK=<step 1> REFLEX_FUND_WEI=<wei> forge script script/platform/DeployReflexV2.s.sol --rpc-url lasna --broadcast
///      Safe to run again: with REFLEX set it deploys nothing.
contract DeployReflexV2 is PlatformConfig {
    function run() external returns (PoolReflexV2 reflex) {
        return deploy(vm.envAddress("HOOK"), vm.envUint("REFLEX_FUND_WEI"), _existing("REFLEX"));
    }

    function deploy(address hook, uint256 fund, address existing) public returns (PoolReflexV2 reflex) {
        _requireChain(LASNA);
        // It pays for reactions until the watch fees arrive, and has no withdraw: keep it lab-sized.
        require(fund > 0 && fund <= 1 ether, "REFLEX_FUND_WEI must be above 0 and at most 1 lREACT");
        address owner = _start();
        if (existing == address(0)) {
            reflex = new PoolReflexV2{value: fund}(BASE_SEPOLIA, hook, BASE_SEPOLIA, owner);
        } else {
            reflex = PoolReflexV2(payable(existing));
        }
        vm.stopBroadcast();
        require(reflex.hook() == hook && reflex.owner() == owner, "REFLEX watches another hook or has another owner");
        console.log("REFLEX=%s", address(reflex));
    }
}
