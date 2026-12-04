// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";

import {ILreactFaucet} from "@platform/WatchTank.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice Buys lREACT on Lasna for the sender with Base Sepolia ETH, through Reactive's faucet (1 transaction): the same
///         route as `script/GetLreact.s.sol`, for the platform's scripts (no key needed in a rehearsal on anvil).
/// @dev forge script script/platform/BuyLreact.s.sol --sig "buy(uint256)" <wei> --rpc-url base_sepolia --broadcast.
///      The faucet gives 100 lREACT per ETH, on Lasna, a few seconds later. It keeps what is above its cap.
contract BuyLreact is PlatformConfig {
    function buy(uint256 amount) external {
        _requireChain(BASE_SEPOLIA);
        require(amount > 0 && amount <= MAX_FAUCET_WEI, "amount out of range: above the faucet's cap is lost");
        address me = _start();
        ILreactFaucet(LREACT_FAUCET).request{value: amount}(me);
        vm.stopBroadcast();
        console.log("FAUCET_WEI=%s", amount);
        console.log("LREACT_EXPECTED=%s", amount * 100);
    }
}
