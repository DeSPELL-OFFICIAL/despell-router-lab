// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";

import {PoolGuardV2} from "../../src/platform/PoolGuardV2.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice For a rehearsal on a local fork only: plays Reactive Network's part by sending, as the callback proxy, the
///         mark PoolReflexV2 would have asked for after the `FeeUpdated` in `originTx`. It cannot run on a real chain,
///         where nobody sends as the proxy.
/// @dev anvil --fork-url <Base Sepolia> --auto-impersonate, then
///      forge script script/platform/RehearseMark.s.sol --sig "mark(address,address,bytes32,uint64,uint256,bytes32)"
///      <guard> <reflex> <poolId> <change> <originBlock> <originTx> --rpc-url <anvil> --broadcast --unlocked
///      --sender <callback proxy>
contract RehearseMark is PlatformConfig {
    function mark(
        PoolGuardV2 guard,
        address reflex,
        bytes32 poolId,
        uint64 change,
        uint256 originBlock,
        bytes32 originTx
    ) external {
        _requireChain(BASE_SEPOLIA);
        vm.startBroadcast(CALLBACK_PROXY);
        guard.mark(reflex, poolId, 2, "fee_changed", change, originBlock, originTx);
        vm.stopBroadcast();
        console.log("REHEARSED_CHANGE=%s", change);
        console.log("STATUS=%s", guard.statusOf(poolId));
    }
}
