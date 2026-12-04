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
///      refuses, the deposit still goes through, the money waits here for that target, and anyone can call `topUp`
///      later. Nobody can move it anywhere else.
contract WatchTank is IWatchTank {
    /// @notice Share of the tank that goes to PoolGuard's callbacks, in basis points. The rest goes to PoolReflex.
    uint256 public constant GUARD_BPS = 500;
    /// @notice A deposit that leaves this much in the tank tops up.
    uint256 public immutable refillAt;
    /// @notice Gas each of the two targets gets in a top-up.
    uint256 public constant TARGET_GAS = 125_000;
    /// @notice Gas every deposit must have left, whether or not it tops up, so that the gas a wallet estimated does not
    ///         depend on what other people deposited first, and a low gas limit cannot make a top-up fail quietly.
    uint256 public constant TOP_UP_GAS = 420_000;
    /// @notice Most ETH one faucet request may carry. The Base Sepolia faucet keeps what is above its cap without giving
    ///         lREACT; the cap it holds is 1 ETH (its owner may change it), lower than the 5 ETH in Reactive's docs
    ///         (https://dev.reactive.network/reactive-mainnet).
    uint256 public constant MAX_FAUCET_REQUEST = 1 ether;

    ICallbackProxy public immutable callbackProxy;
    ILreactFaucet public immutable faucet;
    /// @notice May set the two targets, once.
    address public immutable owner;

    address public guard;
    address public reflex;
    /// @notice ETH a refusal (or the faucet's cap) left here for each target. It goes to that target only.
    uint256 public heldForGuard;
    uint256 public heldForReflex;
    /// @dev 1 while free, 2 while a top-up is sending.
    uint256 private _lock = 1;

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
    error TopUpInProgress();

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
        if (gasleft() < TOP_UP_GAS) revert NeedMoreGas();
        emit Deposited(msg.sender, msg.value);
        if (_lock == 2 || guard == address(0) || address(this).balance < refillAt) return;
        _topUp();
    }

    /// @notice Sends what is in the tank on. Anyone may call it at any time.
    function topUp() external returns (uint256 toGuard, uint256 toReflex) {
        if (guard == address(0)) revert TargetsNotSet();
        if (_lock == 2) revert TopUpInProgress();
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

    /// @dev Only new money is split. What a target was refused, or the faucet's cap held back, stays apart for it.
    function _topUp() private returns (uint256 toGuard, uint256 toReflex) {
        _lock = 2;
        uint256 fresh = address(this).balance - heldForGuard - heldForReflex;
        uint256 freshToGuard = fresh * GUARD_BPS / 10_000;
        uint256 owedReflex = heldForReflex + fresh - freshToGuard;
        toGuard = heldForGuard + freshToGuard;
        toReflex = owedReflex > MAX_FAUCET_REQUEST ? MAX_FAUCET_REQUEST : owedReflex;
        heldForGuard = 0;
        heldForReflex = owedReflex - toReflex;
        if (!_send(address(callbackProxy), toGuard, abi.encodeCall(ICallbackProxy.depositTo, (guard)))) {
            heldForGuard = toGuard;
            emit TopUpRefused(guard, toGuard);
            toGuard = 0;
        }
        if (!_send(address(faucet), toReflex, abi.encodeCall(ILreactFaucet.request, (reflex)))) {
            heldForReflex += toReflex;
            emit TopUpRefused(reflex, toReflex);
            toReflex = 0;
        }
        emit ToppedUp(toGuard, toReflex);
        _lock = 1;
    }

    /// @dev Never reverts: a target that refuses, or runs out of `TARGET_GAS`, leaves its share in the tank.
    function _send(address target, uint256 value, bytes memory data) private returns (bool ok) {
        (ok,) = target.call{value: value, gas: TARGET_GAS}(data);
    }
}
