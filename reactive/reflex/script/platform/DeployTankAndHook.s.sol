// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";

import {OpenFeeHook} from "@platform/OpenFeeHook.sol";
import {ICallbackProxy, ILreactFaucet, WatchTank} from "@platform/WatchTank.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice Step 1 of 4, on Base Sepolia (2 transactions): WatchTank, then OpenFeeHook through the CREATE2 deployer at
///         an address that carries only the `beforeInitialize` flag.
/// @dev forge script script/platform/DeployTankAndHook.s.sol --rpc-url base_sepolia --broadcast
///      Safe to run again: with TANK set it keeps that tank, and a hook already at the mined address is kept.
contract DeployTankAndHook is PlatformConfig {
    function run() external returns (WatchTank tank, OpenFeeHook hook) {
        return deploy(_existing("TANK"));
    }

    function deploy(address existingTank) public returns (WatchTank tank, OpenFeeHook hook) {
        _requireChain(BASE_SEPOLIA);
        address owner = _start();
        if (existingTank == address(0)) {
            tank = new WatchTank(ICallbackProxy(CALLBACK_PROXY), ILreactFaucet(LREACT_FAUCET), owner, REFILL_AT);
        } else {
            tank = WatchTank(payable(existingTank));
            require(tank.owner() == owner, "TANK belongs to someone else");
        }

        // Anyone who deploys the same code with the same arguments gets this address, so doing it first gains nothing.
        bytes memory args = abi.encode(IPoolManager(POOL_MANAGER), USDC, tank, WATCH_FEE);
        (address mined, bytes32 salt) = _mine(abi.encodePacked(type(OpenFeeHook).creationCode, args));
        if (mined.code.length == 0) {
            hook = new OpenFeeHook{salt: salt}(IPoolManager(POOL_MANAGER), USDC, tank, WATCH_FEE);
            require(address(hook) == mined, "hook address mismatch");
        } else {
            hook = OpenFeeHook(mined);
        }
        vm.stopBroadcast();

        require(address(hook.tank()) == address(tank) && hook.watchFee() == WATCH_FEE, "hook settings");
        console.log("TANK=%s", address(tank));
        console.log("HOOK=%s", address(hook));
    }

    /// @dev The first salt whose CREATE2 address carries exactly the hook's flags. Unlike v4's HookMiner it does not
    ///      skip an address that already holds code, so running the script again finds the hook it deployed.
    function _mine(bytes memory initCode) internal pure returns (address mined, bytes32 salt) {
        bytes32 initCodeHash = keccak256(initCode);
        for (uint256 i; i < 1_000_000; i++) {
            salt = bytes32(i);
            mined = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_FACTORY, salt, initCodeHash))))
            );
            if (uint160(mined) & Hooks.ALL_HOOK_MASK == HOOK_FLAGS) return (mined, salt);
        }
        revert("no salt found");
    }
}
