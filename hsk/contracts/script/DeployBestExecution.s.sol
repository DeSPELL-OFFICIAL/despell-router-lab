// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BestExecutionEscrow} from "../src/BestExecutionEscrow.sol";

/**
 * @notice Deploys BestExecutionEscrow. A person runs it; the key never comes from this repository. It signs with
 *         PRIVATE_KEY when the environment has it (reactive/scripts/with-key.mjs hands a key to this process only and
 *         scrubs it from the output), and otherwise with the wallet named on the command line (scripts/run-deploy-*.sh:
 *         --account <keystore name>, --ledger).
 *
 *   forge script script/DeployBestExecution.s.sol --sig "run(address,address)" <token> <registrar> --rpc-url <rpc> ...
 *
 * On HashKey Chain (177) the token must be its USDT, the one the direct-payment path holds.
 */
contract DeployBestExecution is Script {
    address internal constant HSK_USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    bytes32 internal constant DOMAIN_SEPARATOR = 0x07a52cd8fa76bf3aefdf141eecda0039e22674104bee690ea9d3b291ba2362d5;

    error WrongTokenForChain(uint256 chainId, address token);
    error DeployCheckFailed(string what);

    /**
     * @notice PRIVATE_KEY as 32 bytes of hex, with or without 0x; 0 when it is not set. Anything else stops the
     *         deploy: a 64-digit key without 0x must never be read as a decimal number (another key).
     */
    function envKey() public view returns (uint256) {
        string memory raw = vm.envOr("PRIVATE_KEY", string(""));
        bytes memory b = bytes(raw);
        if (b.length == 0) return 0;
        if (b.length == 64) raw = string.concat("0x", raw);
        else if (b.length != 66 || b[0] != "0" || (b[1] != "x" && b[1] != "X")) revert DeployCheckFailed("PRIVATE_KEY");
        uint256 key = vm.parseUint(raw);
        if (key == 0) revert DeployCheckFailed("PRIVATE_KEY");
        return key;
    }

    function run(address token, address registrar) external returns (BestExecutionEscrow escrow) {
        if (block.chainid == 177 && token != HSK_USDT) revert WrongTokenForChain(block.chainid, token);
        if (token.code.length == 0) revert DeployCheckFailed("token has no code on this chain");

        uint256 key = envKey();
        if (key != 0) vm.startBroadcast(key);
        else vm.startBroadcast();
        escrow = new BestExecutionEscrow(IERC20(token), registrar);
        vm.stopBroadcast();

        if (address(escrow.TOKEN()) != token) revert DeployCheckFailed("TOKEN");
        if (escrow.REGISTRAR() != registrar) revert DeployCheckFailed("REGISTRAR");
        if (escrow.totalLocked() != 0) revert DeployCheckFailed("totalLocked");
        if (escrow.DOMAIN_SEPARATOR() != DOMAIN_SEPARATOR) revert DeployCheckFailed("DOMAIN_SEPARATOR");

        console2.log("chain", block.chainid);
        console2.log("escrow", address(escrow));
        console2.log("token", token);
        console2.log("registrar", registrar);
    }
}
