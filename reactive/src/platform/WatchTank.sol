// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IWatchTank {
    function deposit() external payable;
}

/// @notice Reactive's callback proxy on this chain (https://dev.reactive.network/economy).
interface ICallbackProxy {
    function depositTo(address account) external payable;
    function debt(address account) external view returns (uint256);
    function reserves(address account) external view returns (uint256);
}

/// @notice Reactive's testnet faucet: ETH here becomes lREACT for `receiver` on Lasna, 100 for 1.
interface ILreactFaucet {
    function request(address receiver) external payable;
}

/// @title WatchTank
/// @notice Collects the watch fees pool owners pay and turns them into what the watch runs on: callback reserves for
///         PoolGuard on this chain and lREACT for PoolReflex on Lasna. Nobody can take the money out any other way.
/// @dev A deposit that finds enough in the tank tops both up in the same transaction. If the proxy or the faucet
///      refuses, the deposit still goes through, the money waits here, and anyone can call `topUp` later.
contract WatchTank is IWatchTank {
    /// @notice Share of the tank that goes to PoolGuard's callbacks, in basis points. The rest goes to PoolReflex.
    uint256 public constant GUARD_BPS = 500;
    /// @notice A deposit that leaves this much in the tank tops up.
    uint256 public immutable refillAt;
    /// @notice Gas each of the two targets gets in a top-up.
    uint256 public constant TARGET_GAS = 125_000;
    /// @notice Gas a deposit must have left when a top-up is due, so a low gas limit cannot make it fail quietly.
    uint256 public constant TOP_UP_GAS = 320_000;

    ICallbackProxy public immutable callbackProxy;
    ILreactFaucet public immutable faucet;
    /// @notice May set the two targets, once.
    address public immutable owner;

    address public guard;
    address public reflex;

    event TargetsSet(address indexed guard, address indexed reflex);
    event Deposited(address indexed from, uint256 amount);
    event ToppedUp(uint256 toGuard, uint256 toReflex);
    /// @notice The proxy (`guard`) or the faucet (`reflex`) refused its share; it stays in the tank.
    event TopUpRefused(address indexed target, uint256 amount);

    error NotOwner();
    error TargetsAlreadySet();
    error TargetsNotSet();
    error ZeroAddress();
    error NothingToSend();
    error NeedMoreGas();

    constructor(ICallbackProxy callbackProxy_, ILreactFaucet faucet_, address owner_, uint256 refillAt_) {
        if (address(callbackProxy_) == address(0) || address(faucet_) == address(0) || owner_ == address(0)) {
            revert ZeroAddress();
        }
        callbackProxy = callbackProxy_;
        faucet = faucet_;
        owner = owner_;
        refillAt = refillAt_;
    }

    /// @notice Anyone may add to the tank.
    receive() external payable {
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice Points the tank at PoolGuard and PoolReflex, once.
    function setTargets(address guard_, address reflex_) external {
        if (msg.sender != owner) revert NotOwner();
        if (guard != address(0)) revert TargetsAlreadySet();
        if (guard_ == address(0) || reflex_ == address(0)) revert ZeroAddress();
        guard = guard_;
        reflex = reflex_;
        emit TargetsSet(guard_, reflex_);
    }

    /// @inheritdoc IWatchTank
    function deposit() external payable {
        emit Deposited(msg.sender, msg.value);
        if (guard == address(0) || address(this).balance < refillAt) return;
        if (gasleft() < TOP_UP_GAS) revert NeedMoreGas();
        _topUp();
    }

    /// @notice Sends what is in the tank on. Anyone may call it at any time.
    function topUp() external returns (uint256 toGuard, uint256 toReflex) {
        if (guard == address(0)) revert TargetsNotSet();
        if (address(this).balance == 0) revert NothingToSend();
        return _topUp();
    }

    /// @notice What PoolGuard has left on this chain. PoolReflex's lREACT is on Lasna: read its balance there.
    /// @return inTank ETH waiting here.
    /// @return guardBalance ETH PoolGuard holds.
    /// @return guardReserves ETH PoolGuard has deposited with the callback proxy.
    /// @return guardDebt ETH PoolGuard owes. While this is above 0, no mark arrives.
    function health()
        external
        view
        returns (uint256 inTank, uint256 guardBalance, uint256 guardReserves, uint256 guardDebt)
    {
        inTank = address(this).balance;
        guardBalance = guard.balance;
        guardReserves = callbackProxy.reserves(guard);
        guardDebt = callbackProxy.debt(guard);
    }

    function _topUp() private returns (uint256 toGuard, uint256 toReflex) {
        uint256 balance = address(this).balance;
        toGuard = balance * GUARD_BPS / 10_000;
        toReflex = balance - toGuard;
        if (!_send(address(callbackProxy), toGuard, abi.encodeCall(ICallbackProxy.depositTo, (guard)))) {
            emit TopUpRefused(guard, toGuard);
            toGuard = 0;
        }
        if (!_send(address(faucet), toReflex, abi.encodeCall(ILreactFaucet.request, (reflex)))) {
            emit TopUpRefused(reflex, toReflex);
            toReflex = 0;
        }
        emit ToppedUp(toGuard, toReflex);
    }

    /// @dev Never reverts: a target that refuses, or runs out of `TARGET_GAS`, leaves its share in the tank.
    function _send(address target, uint256 value, bytes memory data) private returns (bool ok) {
        (ok,) = target.call{value: value, gas: TARGET_GAS}(data);
    }
}
