// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployBestExecution} from "../script/DeployBestExecution.s.sol";

/// How the deploy script reads PRIVATE_KEY. The values are throwaway test keys.
contract DeployBestExecutionKeyTest is Test {
    /// One test on purpose: vm.setEnv changes the whole process, so cases in parallel tests would race.
    function test_EnvKey_IsHexOrNothing() public {
        DeployBestExecution deployer = new DeployBestExecution();

        // Test values are built from halves so no 64-digit hex literal sits in the repository.
        string memory ones = "11111111111111111111111111111111";
        string memory zeros = "00000000000000000000000000000000";
        uint256 onesKey = type(uint256).max / 15; // 0x1111…1111, 64 digits

        vm.setEnv("PRIVATE_KEY", "");
        assertEq(deployer.envKey(), 0, "unset");

        // A 64-digit key of only decimal digits, without 0x, is still hex: never read as a decimal number.
        vm.setEnv("PRIVATE_KEY", string.concat(ones, ones));
        assertEq(deployer.envKey(), onesKey, "no 0x");
        vm.setEnv("PRIVATE_KEY", string.concat("0x", ones, ones));
        assertEq(deployer.envKey(), onesKey, "0x");

        // Upper-case hex digits and 0X are fine.
        vm.setEnv("PRIVATE_KEY", string.concat("0X", "ABCDEF", zeros, "0000000000000000000000000a"));
        assertEq(deployer.envKey(), (uint256(0xabcdef) << 232) | 0xa, "upper case");

        string[4] memory bad = [
            "0x1234",
            "123456789012345678901234567890",
            string.concat("0x", zeros, zeros),
            string.concat("0x", ones, "1111111111111111111111111111111g")
        ];
        for (uint256 i = 0; i < bad.length; i++) {
            vm.setEnv("PRIVATE_KEY", bad[i]);
            vm.expectRevert(abi.encodeWithSelector(DeployBestExecution.DeployCheckFailed.selector, "PRIVATE_KEY"));
            deployer.envKey();
        }
        vm.setEnv("PRIVATE_KEY", "");
    }
}
