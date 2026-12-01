// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {IPayer} from "@reactive/src/interfaces/IPayer.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {AbstractReactive} from "@reactive/src/base/AbstractReactive.sol";

import {PoolGuardV2} from "./PoolGuardV2.sol";

/// @title PoolReflexV2
/// @notice The router's reflex for every pool on the platform's hook. It listens to the hook's numbered `FeeUpdated`
///         on the origin chain, one subscription for all pools, and asks PoolGuard to mark the pool that changed. It
///         can only ask for a tighter mark.
/// @dev Runs on Reactive Network (Lasna testnet). The reflex table is the router's, change kind by change kind: the
///      hook's pools can only change their fee, so only `fee_changed` is wired to an event; the rest is the table.
contract PoolReflexV2 is AbstractReactive {
    /// @notice keccak256("FeeUpdated(bytes32,uint64,uint24,uint24)"), emitted by OpenFeeHook.
    uint256 public constant FEE_UPDATED_TOPIC0 = uint256(keccak256("FeeUpdated(bytes32,uint64,uint24,uint24)"));
    bytes32 public constant FEE_CHANGED = "fee_changed";
    /// @notice Gas for the PoolGuard callback; Reactive ignores requests under 100,000. The proxy keeps `_extraGas` and
    ///         `_maxChargeGas` of it for its own accounting (80,000 and 50,000, read from the Base Sepolia proxy at
    ///         block 66127369; https://dev.reactive.network/economy). The fee is charged on gas used, not on this limit.
    uint64 public constant CALLBACK_GAS_LIMIT = 400_000;
    /// @notice Gas a transfer must bring for it to settle debt on arrival.
    uint256 public constant COVER_GAS = 100_000;

    uint256 public immutable originChainId;
    address public immutable hook;
    uint256 public immutable destinationChainId;
    address public immutable owner;

    /// @notice PoolGuard on the destination chain. Set once by the owner after PoolGuard is deployed, because
    ///         PoolGuard needs this contract's address at construction.
    address public guard;

    event GuardSet(address indexed guard);
    /// @notice The reflex fired for one pool change and a mark was requested.
    event Reflex(
        bytes32 indexed poolId,
        bytes32 reason,
        uint8 status,
        uint64 change,
        uint24 oldFee,
        uint24 newFee,
        uint256 originBlock,
        bytes32 indexed originTx
    );

    error NotOwner();
    error GuardAlreadySet();
    error ZeroAddress();

    constructor(uint256 originChainId_, address hook_, uint256 destinationChainId_, address owner_) payable {
        if (hook_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        originChainId = originChainId_;
        hook = hook_;
        destinationChainId = destinationChainId_;
        owner = owner_;
        SYSTEM.subscribe(originChainId_, hook_, FEE_UPDATED_TOPIC0, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }

    function setGuard(address guard_) external {
        if (msg.sender != owner) revert NotOwner();
        if (guard != address(0)) revert GuardAlreadySet();
        if (guard_ == address(0)) revert ZeroAddress();
        guard = guard_;
        emit GuardSet(guard_);
    }

    /// @notice The router's reflex for each change kind: 3 block, 2 narrow (restrict), 0 no mark.
    /// @dev `paused` closes the route but keeps the trust level, and `stale` changes nothing, so neither is a mark.
    function reflexFor(bytes32 kind) public pure returns (uint8) {
        if (
            kind == "code_changed" || kind == "token_code_changed" || kind == "implementation_changed"
                || kind == "sell_reverted"
        ) return 3;
        if (
            kind == "owner_changed" || kind == FEE_CHANGED || kind == "reserve_below_band"
                || kind == "round_trip_loss_up"
        ) return 2;
        return 0;
    }

    /// @dev Never reverts on a log it ignores: Reactive bills a reverted `react` in full. A pool's opening (change 1)
    ///      is marked like any other change, so a new pool starts narrowed until its test passes.
    function react(LogRecord calldata log_) external onlySystem {
        if (log_.chainId != originChainId || log_.contractAddress != hook || log_.topic0 != FEE_UPDATED_TOPIC0) return;
        if (guard == address(0)) return;

        (uint24 oldFee, uint24 newFee) = abi.decode(log_.data, (uint24, uint24));
        uint8 status = reflexFor(FEE_CHANGED);
        _requestMark(log_, status);
        emit Reflex(
            bytes32(log_.topic1),
            FEE_CHANGED,
            status,
            uint64(log_.topic2),
            oldFee,
            newFee,
            log_.blockNumber,
            bytes32(log_.txHash)
        );
    }

    /// @notice Pays debt with the lREACT that arrives. Reactive stops calling `react` while this contract owes
    ///         anything, and a plain transfer settles nothing by itself, so the watch would stay stopped until someone
    ///         called `coverDebt`. With this it resumes by itself when the next watch fees arrive.
    /// @dev Never reverts, and does nothing when the sender passes little gas, so no transfer can fail because of it.
    receive() external payable override(AbstractPayer, IPayer) {
        if (gasleft() < COVER_GAS) return;
        (bool ok, bytes memory result) = address(SYSTEM).staticcall(abi.encodeCall(IPayable.debt, (address(this))));
        if (!ok || result.length != 32) return;
        uint256 owed = abi.decode(result, (uint256));
        if (owed == 0) return;
        if (owed > address(this).balance) owed = address(this).balance;
        (ok,) = address(SYSTEM).call{value: owed}("");
    }

    /// @notice Pays any debt to the system contract from this contract's balance. Anyone may call it.
    function coverDebt() external {
        _coverDebt();
    }

    function _requestMark(LogRecord calldata log_, uint8 status) private {
        // The proxy replaces the first argument with this contract's address.
        bytes memory payload = abi.encodeCall(
            PoolGuardV2.mark,
            (
                address(0),
                bytes32(log_.topic1),
                status,
                FEE_CHANGED,
                uint64(log_.topic2),
                log_.blockNumber,
                bytes32(log_.txHash)
            )
        );
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: destinationChainId, recipient: guard, gasLimit: CALLBACK_GAS_LIMIT, payload: payload
            })
        );
    }
}
