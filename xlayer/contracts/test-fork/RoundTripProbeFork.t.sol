// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {RoundTripProbe} from "../src/RoundTripProbe.sol";
import {XLayerUniswapV3} from "../script/BuyUsdt0.s.sol";

/// The round trip probe on a fork of X Layer mainnet, placed the way the patrol places it (code at a fresh address,
/// native coin dealt), through the official SwapRouter02 and the WOKB/USD₮0 0.05% pool. Nothing is sent.
/// Run: FOUNDRY_PROFILE=fork forge test --match-contract RoundTripProbeForkTest -vv
contract RoundTripProbeForkTest is Test {
    address internal constant PROBE = address(uint160(uint256(keccak256("RoundTripProbeForkTest"))));

    function setUp() public {
        vm.createSelectFork("xlayer");
        vm.etch(PROBE, type(RoundTripProbe).runtimeCode);
    }

    /// The three sizes the patrol uses: 0.1%, 1% and 5% of the WOKB in the pool. Each from the same state.
    function test_theSeededPoolLosesOnlyItsFee() public {
        uint256 reserve = IERC20(XLayerUniswapV3.WOKB).balanceOf(XLayerUniswapV3.POOL);
        uint16[3] memory sizes = [uint16(10), 100, 500];
        for (uint256 i = 0; i < sizes.length; i++) {
            uint256 snapshot = vm.snapshotState();
            uint256 amountIn = reserve * sizes[i] / 10_000;
            vm.deal(PROBE, amountIn + 1 ether);
            (uint8 status, uint256 bought, uint256 soldBack) = RoundTripProbe(payable(PROBE))
                .roundTrip(
                    XLayerUniswapV3.SWAP_ROUTER_02,
                    XLayerUniswapV3.WOKB,
                    XLayerUniswapV3.USDT0,
                    XLayerUniswapV3.FEE,
                    amountIn
                );
            assertEq(status, 0, "both legs ran");
            assertGt(bought, 0);
            uint256 lossBps = (amountIn - soldBack) * 10_000 / amountIn;
            // The fee share is 9bp (two 0.05% legs); price impact comes back on the way out.
            assertGe(lossBps, 9);
            assertLt(lossBps, 30);
            vm.revertToState(snapshot);
        }
    }

    /// A USD₮0 blacklist on the probe: the buy delivers, the sell reverts, and the probe says so.
    function test_aBlockedSellIsReported() public {
        uint256 amountIn = 1 ether;
        vm.deal(PROBE, amountIn + 1 ether);
        vm.mockCallRevert(
            XLayerUniswapV3.USDT0,
            abi.encodeWithSignature("transferFrom(address,address,uint256)", PROBE, XLayerUniswapV3.POOL),
            "blacklisted"
        );
        // transferFrom(probe, pool, amount) from the router's pay step: any amount (the mock matches the prefix).
        (uint8 status, uint256 bought,) = RoundTripProbe(payable(PROBE))
            .roundTrip(
                XLayerUniswapV3.SWAP_ROUTER_02,
                XLayerUniswapV3.WOKB,
                XLayerUniswapV3.USDT0,
                XLayerUniswapV3.FEE,
                amountIn
            );
        assertEq(status, 4, "sell reverted");
        assertGt(bought, 0);
    }
}
