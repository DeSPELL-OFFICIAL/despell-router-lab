// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";

import {PoolMarks} from "@platform/PoolMarks.sol";

/// @title PoolGuardV2
/// @notice Public, on-chain marks for pools. When a pool changes a setting, Reactive Network writes a mark here about
///         a second later, and anyone reads it with `statusOf(poolId)`.
/// @dev The rules are in PoolMarks. The contract holds and moves no one's money: the only ETH it handles pays
///      Reactive's callback fees.
contract PoolGuardV2 is AbstractCallback, PoolMarks {
    /// @param callbackProxy_ Reactive's callback proxy on this chain (it delivers and bills the callbacks).
    /// @param reflex_ The reactive contract allowed to mark pools (PoolReflexV2 on Reactive Network).
    /// @param owner_ The account that may set the tester once and reopen pools in an emergency.
    /// @param stableSeconds_ How long a pool must be still before its test may reopen it.
    constructor(IPayable callbackProxy_, address reflex_, address owner_, uint40 stableSeconds_)
        payable
        AbstractCallback(callbackProxy_, reflex_)
        PoolMarks(owner_, stableSeconds_)
    {
        if (address(callbackProxy_) == address(0) || reflex_ == address(0)) revert ZeroAddress();
    }

    /// @notice Called by Reactive's callback proxy, which overwrites the first argument with the address of the
    ///         reactive contract that asked for the callback.
    function mark(
        address reflex_,
        bytes32 poolId,
        uint8 status,
        bytes32 reason,
        uint64 change,
        uint256 originBlock,
        bytes32 originTx
    ) external onlyServiceProvider onlyCallbackSender(reflex_) {
        _report(poolId, status, reason, change, originBlock, originTx);
    }

    /// @notice Pays any callback debt from this contract's balance. Anyone may call it.
    function coverDebt() external {
        _coverDebt();
    }
}
