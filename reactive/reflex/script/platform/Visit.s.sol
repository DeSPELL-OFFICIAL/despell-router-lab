// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {IPositionManager} from "v4-periphery/src/interfaces/IPositionManager.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";
import {Actions} from "v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {GuardedSwap} from "@platform/GuardedSwap.sol";
import {OpenFeeHook} from "@platform/OpenFeeHook.sol";
import {PoolTester} from "@platform/PoolTester.sol";
import {PlatformConfig} from "./PlatformConfig.sol";

/// @notice What a visitor does on the platform, one action per call, with the visitor's own wallet on Base Sepolia.
///         Reads (the test's preview, the quote) run before the broadcast, so they are never sent.
/// @dev forge script script/platform/Visit.s.sol --sig "<action>(<types>)" <args> --rpc-url base_sepolia --broadcast
///      Every action takes the contracts it uses as arguments, so nothing comes from the environment but the key.
contract Visit is PlatformConfig {
    using StateLibrary for IPoolManager;

    /// @notice About 1650.83 USDC per ETH, the price of the earlier test pool.
    int24 internal constant START_TICK = -202230;
    /// @notice Width of the visitor's ETH-only position, in tick spacings.
    int24 internal constant SEED_SPACINGS = 10;

    /// @notice Opens a pool and adds ETH-only liquidity just above its price (2 transactions). The pool is the
    ///         visitor's: only they change its fee, and the position is theirs.
    function open(OpenFeeHook hook, uint24 fee, uint256 seedWei) external returns (bytes32 poolId, uint256 tokenId) {
        _requireChain(BASE_SEPOLIA);
        uint160 price = TickMath.getSqrtPriceAtTick(START_TICK);
        address visitor = _start();
        (poolId,) = hook.openPool{value: hook.watchFee(), gas: OPEN_GAS}(price, fee);
        vm.stopBroadcast();
        tokenId = _seed(hook.keyOf(poolId), seedWei, visitor);
        require(hook.ownerOf(poolId) == visitor, "owner");
        console.log("POOL=%s", vm.toString(poolId));
        console.log("POSITION=%s", tokenId);
    }

    /// @notice Adds ETH-only liquidity just above the price of any pool on the hook (1 transaction). Anyone may.
    function addLiquidity(OpenFeeHook hook, bytes32 poolId, uint256 seedWei) external returns (uint256 tokenId) {
        _requireChain(BASE_SEPOLIA);
        address visitor = _sender();
        tokenId = _seed(hook.keyOf(poolId), seedWei, visitor);
        console.log("POSITION=%s", tokenId);
    }

    /// @notice Changes the fee of the visitor's pool (1 transaction).
    function setFee(OpenFeeHook hook, bytes32 poolId, uint24 fee) external {
        _requireChain(BASE_SEPOLIA);
        _start();
        hook.setFee{value: hook.watchFee(), gas: SET_FEE_GAS}(poolId, fee);
        vm.stopBroadcast();
        console.log("CHANGE=%s", hook.changeOf(poolId));
        console.log("FEE=%s", hook.feeOf(poolId));
    }

    /// @notice Reopens a narrowed pool through the on-chain test (1 transaction). Anyone may do this. If the preview
    ///         does not pass, nothing is sent and the script fails with the outcome and when to retry.
    function reopen(PoolTester tester, bytes32 poolId) external {
        _requireChain(BASE_SEPOLIA);
        PoolTester.Report memory r = tester.preview(poolId);
        console.log("OUTCOME=%s", uint256(r.outcome));
        console.log("RETRY_AT=%s", r.retryAt);
        console.log("LOSS_BPS=%s", r.lossBps);
        require(r.outcome == PoolTester.Outcome.Passed, "the test does not pass yet: nothing sent");
        _start();
        tester.reopen(poolId);
        vm.stopBroadcast();
    }

    /// @notice Trades through GuardedSwap for at least 99% of the V4Quoter quote. USDC in is two transactions: an
    ///         allowance of exactly `amountIn` to GuardedSwap, then the swap. ETH in is one.
    /// @dev A pool seeded with ETH only, as `open` does, sells ETH: USDC in fills, ETH in does not until someone bought.
    function swap(GuardedSwap swapper, bytes32 poolId, bool zeroForOne, uint128 amountIn)
        external
        returns (uint256 amountOut)
    {
        _requireChain(BASE_SEPOLIA);
        PoolKey memory key = OpenFeeHook(address(swapper.hook())).keyOf(poolId);
        (uint256 quoted,) = IV4Quoter(QUOTER)
            .quoteExactInputSingle(
                IV4Quoter.QuoteExactSingleParams({
                    poolKey: key, zeroForOne: zeroForOne, exactAmount: amountIn, hookData: ""
                })
            );
        uint128 minOut = uint128(quoted * 99 / 100);
        require(minOut > 0, "quote too small");
        _start();
        if (!zeroForOne) IERC20(USDC).approve(address(swapper), amountIn);
        amountOut = swapper.swapExactIn{value: zeroForOne ? amountIn : 0}(
            key, zeroForOne, amountIn, minOut, block.timestamp + 300
        );
        vm.stopBroadcast();
        console.log("QUOTED=%s", quoted);
        console.log("OUT=%s", amountOut);
    }

    /// @notice Takes the visitor's position out of the pool, all of it, back to the visitor (1 transaction).
    function removeLiquidity(uint256 tokenId) external {
        _requireChain(BASE_SEPOLIA);
        IPositionManager pm = IPositionManager(POSITION_MANAGER);
        (PoolKey memory key,) = pm.getPoolAndPositionInfo(tokenId);
        address visitor = _start();
        bytes memory actions = abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR));
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1, visitor);
        pm.modifyLiquidities(abi.encode(actions, params), block.timestamp + 300);
        vm.stopBroadcast();
    }

    /// @dev MINT_POSITION, SETTLE_PAIR pays the ETH (no USDC is owed above the price), SWEEP returns the rounding spare.
    function _seed(PoolKey memory key, uint256 seedWei, address visitor) internal returns (uint256 tokenId) {
        IPositionManager pm = IPositionManager(POSITION_MANAGER);
        (, int24 tick,,) = IPoolManager(POOL_MANAGER).getSlot0(key.toId());
        int24 lower = tick / key.tickSpacing * key.tickSpacing;
        if (lower <= tick) lower += key.tickSpacing; // the first usable tick above the price
        int24 upper = lower + SEED_SPACINGS * key.tickSpacing;
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmount0(
            TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), seedWei
        );
        require(liquidity > 0, "seed too small");
        bytes memory actions =
            abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP));
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(key, lower, upper, liquidity, seedWei + 1, uint128(0), visitor, bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, visitor);
        // Read during simulation: if another mint lands first, the real id is higher (see the Transfer event).
        tokenId = pm.nextTokenId();
        _start();
        pm.modifyLiquidities{value: seedWei + 1}(abi.encode(actions, params), block.timestamp + 300);
        vm.stopBroadcast();
    }
}
