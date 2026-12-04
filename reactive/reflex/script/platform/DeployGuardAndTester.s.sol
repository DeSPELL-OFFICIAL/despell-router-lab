// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";

import {GuardedSwap} from "@platform/GuardedSwap.sol";
import {PoolTester} from "@platform/PoolTester.sol";
import {WatchTank} from "@platform/WatchTank.sol";
import {IOpenFeeHook} from "@platform/interfaces/IOpenFeeHook.sol";
import {IPoolGuardV2} from "@platform/interfaces/IPoolGuardV2.sol";
import {PoolGuardV2} from "../../src/platform/PoolGuardV2.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice Step 3 of 4, on Base Sepolia (5 transactions): PoolGuardV2 (funded for callbacks, marks only from
///         PoolReflexV2), PoolTester, GuardedSwap, then `guard.setTester` and `tank.setTargets`, each once.
/// @dev TANK=.. HOOK=.. REFLEX=.. GUARD_FUND_WEI=<wei>
///      forge script script/platform/DeployGuardAndTester.s.sol --rpc-url base_sepolia --broadcast
///      Safe to run again: GUARD, TESTER and SWAPPER that are set are kept, and a setting already made is checked.
contract DeployGuardAndTester is PlatformConfig {
    struct Deployed {
        PoolGuardV2 guard;
        PoolTester tester;
        GuardedSwap swapper;
    }

    function run() external returns (Deployed memory d) {
        d.guard = PoolGuardV2(payable(_existing("GUARD")));
        d.tester = PoolTester(_existing("TESTER"));
        d.swapper = GuardedSwap(payable(_existing("SWAPPER")));
        return deploy(
            WatchTank(payable(vm.envAddress("TANK"))),
            vm.envAddress("HOOK"),
            vm.envAddress("REFLEX"),
            vm.envUint("GUARD_FUND_WEI"),
            d
        );
    }

    function deploy(WatchTank tank, address hook, address reflex, uint256 fund, Deployed memory d)
        public
        returns (Deployed memory)
    {
        _requireChain(BASE_SEPOLIA);
        // Callbacks cost about 0.000001 ETH each, and the tank adds 5% of every watch fee.
        require(fund > 0 && fund <= 0.005 ether, "GUARD_FUND_WEI must be above 0 and at most 0.005 ETH");
        address owner = _start();
        if (address(d.guard) == address(0)) {
            d.guard = new PoolGuardV2{value: fund}(IPayable(payable(CALLBACK_PROXY)), reflex, owner, STABLE_SECONDS);
        }
        if (address(d.tester) == address(0)) {
            d.tester = new PoolTester(
                IPoolManager(POOL_MANAGER),
                IOpenFeeHook(hook),
                IPoolGuardV2(address(d.guard)),
                MAX_FEE,
                TRIAL_USDC,
                MAX_LOSS_BPS,
                UNREPORTED_AFTER
            );
        }
        if (address(d.swapper) == address(0)) {
            d.swapper = new GuardedSwap(IPoolManager(POOL_MANAGER), IOpenFeeHook(hook), IPoolGuardV2(address(d.guard)));
        }
        if (d.guard.tester() == address(0)) d.guard.setTester(address(d.tester));
        if (tank.guard() == address(0)) tank.setTargets(address(d.guard), reflex);
        vm.stopBroadcast();

        require(d.guard.owner() == owner && d.guard._CALLBACK_SENDER() == reflex, "GUARD settings");
        require(address(d.guard._SERVICE_PROVIDER()) == CALLBACK_PROXY, "GUARD proxy");
        require(d.guard.tester() == address(d.tester), "GUARD has another tester");
        require(tank.guard() == address(d.guard) && tank.reflex() == reflex, "TANK has other targets");
        require(address(d.tester.hook()) == hook && address(d.tester.guard()) == address(d.guard), "TESTER settings");
        require(address(d.swapper.hook()) == hook && address(d.swapper.guard()) == address(d.guard), "SWAPPER settings");
        console.log("GUARD=%s", address(d.guard));
        console.log("TESTER=%s", address(d.tester));
        console.log("SWAPPER=%s", address(d.swapper));
        return d;
    }
}
