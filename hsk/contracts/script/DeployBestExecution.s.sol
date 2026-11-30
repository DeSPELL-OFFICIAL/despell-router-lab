// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BestExecutionEscrow} from "../src/BestExecutionEscrow.sol";

/**
 * @notice Deploys BestExecutionEscrow. A person runs it (scripts/run-deploy-*.sh); the key comes from their keystore
 *         or hardware wallet, never from this repository.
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

    function run(address token, address registrar) external returns (BestExecutionEscrow escrow) {
        if (block.chainid == 177 && token != HSK_USDT) revert WrongTokenForChain(block.chainid, token);
        if (token.code.length == 0) revert DeployCheckFailed("token has no code on this chain");

        vm.startBroadcast();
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
