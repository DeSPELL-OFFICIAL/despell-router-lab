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
    /// The block of the committed card (cards/196/<pool>.json, 2026-12-02): the pool's price sat inside its liquidity.
    uint256 internal constant CARD_BLOCK = 77_453_361;
    /// 2026-12-07: the price sat at the top of the pool's liquidity, so a 5% buy took all the USD₮0 there was and walked
    /// the empty ticks to the highest price. The 3M probe call read that as a reverted sell and closed /xlayer's lane.
    uint256 internal constant EDGE_BLOCK = 77_852_449;
    /// The patrol's eth_call gas limit (`PROBE_CALL_GAS` in src/patrol/probe.ts; checked against that file below) and
    /// the one it had before.
    uint256 internal constant PATROL_CALL_GAS = 10_000_000;
    uint256 internal constant FIRST_CALL_GAS = 3_000_000;

    function setUp() public {
        forkAt(0);
    }

    /// A fork at `blockNumber` (0: the latest block), with the probe placed the way the patrol places it.
    function forkAt(uint256 blockNumber) internal {
        if (blockNumber == 0) vm.createSelectFork("xlayer");
        else vm.createSelectFork("xlayer", blockNumber);
        vm.etch(PROBE, type(RoundTripProbe).runtimeCode);
    }

    /// The gas the probe's code gets from an eth_call with `callGas`: less the transaction's base cost and its calldata
    /// (a selector and five words, counted as if no byte were zero, so never more than the patrol's call has).
    function executionGas(uint256 callGas) internal pure returns (uint256) {
        return callGas - 21_000 - 16 * (4 + 5 * 32);
    }

    function roundTrip(uint256 amountIn, uint256 callGas)
        internal
        returns (uint8 status, uint256 bought, uint256 soldBack)
    {
        vm.deal(PROBE, amountIn + 1 ether);
        return RoundTripProbe(payable(PROBE)).roundTrip{gas: executionGas(callGas)}(
            XLayerUniswapV3.SWAP_ROUTER_02, XLayerUniswapV3.WOKB, XLayerUniswapV3.USDT0, XLayerUniswapV3.FEE, amountIn
        );
    }

    /// The three sizes the patrol uses: 0.1%, 1% and 5% of the WOKB in the pool. Each from the same state, at the block
    /// of the committed card (the pool has moved since: see the next test).
    function test_theSeededPoolLosesOnlyItsFee() public {
        forkAt(CARD_BLOCK);
        uint256 reserve = IERC20(XLayerUniswapV3.WOKB).balanceOf(XLayerUniswapV3.POOL);
        uint16[3] memory sizes = [uint16(10), 100, 500];
        for (uint256 i = 0; i < sizes.length; i++) {
            uint256 snapshot = vm.snapshotState();
            uint256 amountIn = reserve * sizes[i] / 10_000;
            (uint8 status, uint256 bought, uint256 soldBack) = roundTrip(amountIn, PATROL_CALL_GAS);
            assertEq(status, 0, "both legs ran");
            assertGt(bought, 0);
            uint256 lossBps = (amountIn - soldBack) * 10_000 / amountIn;
            // The fee share is 9bp (two 0.05% legs); price impact comes back on the way out.
            assertGe(lossBps, 9);
            assertLt(lossBps, 30);
            vm.revertToState(snapshot);
        }
    }

    /// At the edge block the 5% buy takes all the USD₮0 above the price (the same 2916.125417 as a 4.5% buy) and walks the
    /// empty ticks to the highest price, about 2.72M gas. With the patrol's gas both legs run and the sell is not
    /// reverted; with the 3M first used, the sell runs out of gas and the probe reads it as reverted. The numbers are
    /// the ones the live eth_call returned at this block.
    function test_aBuyThatEmptiesTheRangeStillSellsBack() public {
        forkAt(EDGE_BLOCK);
        uint256 amountIn = IERC20(XLayerUniswapV3.WOKB).balanceOf(XLayerUniswapV3.POOL) * 500 / 10_000;
        assertEq(amountIn, 50_037_982_041_301_363_070);

        uint256 snapshot = vm.snapshotState();
        uint256 routerBefore = XLayerUniswapV3.SWAP_ROUTER_02.balance;
        (uint8 status, uint256 bought, uint256 soldBack) = roundTrip(amountIn, PATROL_CALL_GAS);
        assertEq(status, 0, "both legs ran, the sell did not revert");
        assertEq(bought, 2_916_125_417);
        assertEq(soldBack, 43_970_375_058_235_986_105);
        // Most of the loss is the OKB the buy could not use: SwapRouter02 keeps it (the probe does not call refundETH).
        // On what was used, the loss is the two 0.05% fees.
        uint256 unused = XLayerUniswapV3.SWAP_ROUTER_02.balance - routerBefore;
        assertGt(unused, 6 ether);
        uint256 used = amountIn - unused;
        assertLt((used - soldBack) * 10_000 / used, 10);
        vm.revertToState(snapshot);

        (status, bought, soldBack) = roundTrip(amountIn, FIRST_CALL_GAS);
        assertEq(status, 4, "under 3M the sell runs out of gas and reads as reverted");
        assertEq(bought, 2_916_125_417);
    }

    /// The gas above is the patrol's: the constant the TypeScript patrol sends with each round trip call.
    function test_theGasIsThePatrols() public {
        string memory probe = vm.readFile(string.concat(vm.projectRoot(), "/../src/patrol/probe.ts"));
        assertTrue(vm.contains(probe, "export const PROBE_CALL_GAS = 10_000_000n;"));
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
