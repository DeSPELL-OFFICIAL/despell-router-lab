// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

/// Uniswap v3 on X Layer mainnet (chain 196), from https://developers.uniswap.org/docs/protocols/v3/deployments/v3-xlayer-deployments,
/// and USD₮0 on X Layer from https://www.okx.com/help/usdt0-faq.
library XLayerUniswapV3 {
    uint256 internal constant CHAIN_ID = 196;
    address internal constant FACTORY = 0x4B2ab38DBF28D31D467aA8993f6c2585981D6804;
    address internal constant QUOTER_V2 = 0xD1b797D92d87B688193A2B976eFc8D577D204343;
    address internal constant SWAP_ROUTER_02 = 0x4f0C28f5926AFDA16bf2506D5D9e57Ea190f9bcA;
    address internal constant WOKB = 0xe538905cf8410324e03A5A23C1c177a474D59b2b;
    address internal constant USDT0 = 0x779Ded0c9e1022225f8E0630b35a9b54bE713736;
    /// The WOKB/USD₮0 0.05% pool the platform's swap card trades through (factory.getPool(WOKB, USDT0, 500)).
    address internal constant POOL = 0xe3BE6A0137f1b0602Fc1a4841686f43B340a5082;
    uint24 internal constant FEE = 500;
}

interface IUniswapV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IPeripheryImmutable {
    function factory() external view returns (address);
    function WETH9() external view returns (address);
}

/// QuoterV2: not a view (it runs the swap and reverts with the result); a script calls it outside a broadcast, so it
/// only runs in the local simulation.
interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// SwapRouter02 (IV3SwapRouter): no deadline field.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// Buys a little USD₮0 with native OKB through the official Uniswap v3 WOKB/USD₮0 0.05% pool on X Layer mainnet, for
/// the platform's test swaps (DES-835): one transaction, `exactInputSingle` with the OKB as value (the router wraps it),
/// paid to the signer.
///
///   --sig "status()"   read only: the wallet's OKB and USD₮0, and the quote for AMOUNT_IN
///   --sig "buy()"      checks, quotes, then sends the one swap (with PRIVATE_KEY; or --sender for a dry run)
///
/// Before anything is sent it checks: the chain, that the router and the quoter point at the official factory and WOKB,
/// that the factory's pool for the pair and fee is POOL, that the signer is EXPECT_SENDER, that the wallet keeps at
/// least GAS_ROOM after the swap, and that the wallet does not already hold TARGET_USDT0. The minimum received is the
/// quote less 0.5%, so the swap reverts rather than fill worse. After it, the wallet's USD₮0 must have grown by at
/// least that minimum.
///
/// Key: PRIVATE_KEY in the environment (with-key.mjs hands it over and scrubs it from the output). Nothing else is read.
contract BuyUsdt0Script is Script {
    /// OKB to spend: 0.013 OKB (about 1.12 USD on 2026-12-03, at the 2026-12-02 buy's 0.008 OKB for 0.693 USD₮0), so
    /// that with what the wallet holds it reaches TARGET_USDT0.
    uint256 internal constant AMOUNT_IN = 0.013 ether;
    /// OKB the wallet must still hold after the swap, for the test swaps' gas.
    uint256 internal constant GAS_ROOM = 0.002 ether;
    /// Skip when the wallet already holds this much USD₮0: 1 USD₮0, the swap card's smallest amount.
    uint256 internal constant TARGET_USDT0 = 1_000_000;
    uint256 internal constant SLIPPAGE_BPS = 50;

    function status() external {
        onXLayer();
        (, address sender) = signer();
        uint256 quoted = quote();
        console.log("SENDER", sender);
        console.log("OKB_WEI", sender.balance);
        console.log("USDT0_UNITS", IERC20(XLayerUniswapV3.USDT0).balanceOf(sender));
        console.log("QUOTE_USDT0_UNITS", quoted);
    }

    function buy() external {
        onXLayer();
        checkContracts();
        (uint256 key, address sender) = signer();
        address expected = vm.envAddress("EXPECT_SENDER");
        require(sender == expected, "signer is not EXPECT_SENDER");

        IERC20 usdt0 = IERC20(XLayerUniswapV3.USDT0);
        uint256 before = usdt0.balanceOf(sender);
        console.log("USDT0_BEFORE", before);
        if (before >= TARGET_USDT0) {
            console.log("SKIPPED already holds the target");
            return;
        }
        require(sender.balance >= AMOUNT_IN + GAS_ROOM, "not enough OKB for the swap and the gas room");

        uint256 quoted = quote();
        uint256 minOut = quoted * (10_000 - SLIPPAGE_BPS) / 10_000;
        require(minOut > 0, "quote rounds to zero");
        console.log("QUOTE_USDT0_UNITS", quoted);
        console.log("MIN_OUT_USDT0_UNITS", minOut);

        if (key == 0) vm.startBroadcast();
        else vm.startBroadcast(key);
        uint256 out = ISwapRouter02(XLayerUniswapV3.SWAP_ROUTER_02).exactInputSingle{value: AMOUNT_IN}(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: XLayerUniswapV3.WOKB, // secret-scan: allow (a token address, not a key)
                tokenOut: XLayerUniswapV3.USDT0, // secret-scan: allow (a token address, not a key)
                fee: XLayerUniswapV3.FEE,
                recipient: sender,
                amountIn: AMOUNT_IN,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        vm.stopBroadcast();

        uint256 afterBalance = usdt0.balanceOf(sender);
        require(afterBalance >= before + minOut, "USDT0 balance did not grow by the minimum");
        console.log("OUT_USDT0_UNITS", out);
        console.log("USDT0_AFTER", afterBalance);
    }

    function quote() internal returns (uint256 amountOut) {
        (amountOut,,,) = IQuoterV2(XLayerUniswapV3.QUOTER_V2)
            .quoteExactInputSingle(
                IQuoterV2.QuoteExactInputSingleParams({
                    tokenIn: XLayerUniswapV3.WOKB, // secret-scan: allow (a token address, not a key)
                    tokenOut: XLayerUniswapV3.USDT0, // secret-scan: allow (a token address, not a key)
                    amountIn: AMOUNT_IN,
                    fee: XLayerUniswapV3.FEE,
                    sqrtPriceLimitX96: 0
                })
            );
    }

    function checkContracts() internal view {
        require(
            IPeripheryImmutable(XLayerUniswapV3.SWAP_ROUTER_02).factory() == XLayerUniswapV3.FACTORY, "router factory"
        );
        require(IPeripheryImmutable(XLayerUniswapV3.SWAP_ROUTER_02).WETH9() == XLayerUniswapV3.WOKB, "router WETH9");
        require(IPeripheryImmutable(XLayerUniswapV3.QUOTER_V2).factory() == XLayerUniswapV3.FACTORY, "quoter factory");
        require(IPeripheryImmutable(XLayerUniswapV3.QUOTER_V2).WETH9() == XLayerUniswapV3.WOKB, "quoter WETH9");
        require(
            IUniswapV3Factory(XLayerUniswapV3.FACTORY)
                .getPool(XLayerUniswapV3.WOKB, XLayerUniswapV3.USDT0, XLayerUniswapV3.FEE) == XLayerUniswapV3.POOL,
            "factory pool"
        );
    }

    function onXLayer() internal view {
        require(block.chainid == XLayerUniswapV3.CHAIN_ID, "not X Layer mainnet");
    }

    function signer() internal view returns (uint256 key, address sender) {
        key = vm.envOr("PRIVATE_KEY", uint256(0));
        sender = key == 0 ? msg.sender : vm.addr(key);
    }
}
