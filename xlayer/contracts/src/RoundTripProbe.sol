// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IBalanceOf {
    function balanceOf(address account) external view returns (uint256);
}

/// SwapRouter02's exact input swap (IV3SwapRouter: no deadline field).
interface IV3ExactInputSingle {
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

/// The patrol's round trip through a Uniswap v3 pool, the way a trader would make it: buy `token` with native coin
/// through SwapRouter02, then sell everything that arrived back to the wrapped native coin, and count what came back.
///
/// It is never deployed. The patrol places this runtime code at a fresh address with `eth_call` state overrides (the
/// code and a native balance) and calls `roundTrip` at one block, so nothing is sent and nothing is paid. The tokens
/// move through their real transfer code, so a token that taxes, blocks or reverts a sell shows it here.
///
/// The server measures the same round trip with `eth_simulateV1` from an account; X Layer's public RPC does not offer
/// that method, so here the trader is this contract. A token that treats contracts differently from accounts could
/// look cleaner to this probe than to a person, which is one reason a pool's token permissions still have to read
/// clear before anything opens (README, "Live judgment").
contract RoundTripProbe {
    /// Both legs ran. `soldBack` is what the sell paid in the wrapped coin.
    uint8 public constant OK = 0;
    /// The buy reverted: nothing was measured.
    uint8 public constant BUY_REVERTED = 1;
    /// The buy went through but no token arrived: the whole amount is lost.
    uint8 public constant NOTHING_ARRIVED = 2;
    /// The router could not be approved to take the token back.
    uint8 public constant APPROVE_FAILED = 3;
    /// The sell reverted.
    uint8 public constant SELL_REVERTED = 4;

    function roundTrip(address router, address wrapped, address token, uint24 fee, uint256 amountIn)
        external
        returns (uint8 status, uint256 bought, uint256 soldBack)
    {
        uint256 tokenBefore = IBalanceOf(token).balanceOf(address(this));
        try IV3ExactInputSingle(router).exactInputSingle{value: amountIn}(swap(wrapped, token, fee, amountIn)) {}
        catch {
            return (BUY_REVERTED, 0, 0);
        }
        bought = grownBy(token, tokenBefore);
        if (bought == 0) return (NOTHING_ARRIVED, 0, 0);
        if (!approve(token, router, bought)) return (APPROVE_FAILED, bought, 0);

        uint256 wrappedBefore = IBalanceOf(wrapped).balanceOf(address(this));
        try IV3ExactInputSingle(router).exactInputSingle(swap(token, wrapped, fee, bought)) {}
        catch {
            return (SELL_REVERTED, bought, 0);
        }
        soldBack = grownBy(wrapped, wrappedBefore);
        return (OK, bought, soldBack);
    }

    /// What arrived, counted from this contract's balance rather than from the router's return value, so a token that
    /// takes a cut on transfer is measured as the trader would see it. A balance that shrank counts as nothing.
    function grownBy(address token, uint256 before) internal view returns (uint256) {
        uint256 now_ = IBalanceOf(token).balanceOf(address(this));
        return now_ > before ? now_ - before : 0;
    }

    /// `approve` for tokens that return a bool and for tokens that return nothing (USDT-style).
    function approve(address token, address spender, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory answer) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        return ok && (answer.length == 0 || (answer.length == 32 && abi.decode(answer, (bool))));
    }

    function swap(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn)
        internal
        view
        returns (IV3ExactInputSingle.ExactInputSingleParams memory)
    {
        return IV3ExactInputSingle.ExactInputSingleParams({
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            fee: fee,
            recipient: address(this),
            amountIn: amountIn,
            amountOutMinimum: 0,
            sqrtPriceLimitX96: 0
        });
    }

    /// The router may send native coin back (it does not for an exact input, but a refund must not revert the probe).
    receive() external payable {}
}
