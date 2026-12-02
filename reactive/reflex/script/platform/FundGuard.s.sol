// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";

import {ICallbackProxy} from "@platform/WatchTank.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice Adds ETH to PoolGuardV2's callback reserves at Reactive's proxy on Base Sepolia (1 transaction). The proxy
///         pays any debt first. An operator's top-up: the guard's share of the watch fees already covers about 14
///         times today's callback cost (platform-interface.md, The numbers).
/// @dev forge script script/platform/FundGuard.s.sol --sig "fund(address,uint256)" <guard> <wei> --rpc-url base_sepolia
///      (without --broadcast it only simulates; with it, run through ../scripts/with-key.mjs).
contract FundGuard is PlatformConfig {
    /// @notice Most one run may send: a mistyped amount stops before anything is sent.
    uint256 public constant MAX_FUND = 0.01 ether;

    function fund(address guard, uint256 amount) external {
        _requireChain(BASE_SEPOLIA);
        require(guard.code.length > 0, "guard has no code on this chain");
        require(amount > 0 && amount <= MAX_FUND, "amount out of range");
        ICallbackProxy proxy = ICallbackProxy(CALLBACK_PROXY);
        uint256 reserves = proxy.reserves(guard);
        uint256 debt = proxy.debt(guard);
        _start();
        proxy.depositTo{value: amount}(guard);
        vm.stopBroadcast();
        console.log("RESERVES_BEFORE=%s", reserves);
        console.log("DEBT_BEFORE=%s", debt);
        console.log("RESERVES_AFTER=%s", proxy.reserves(guard));
        console.log("DEBT_AFTER=%s", proxy.debt(guard));
    }
}
