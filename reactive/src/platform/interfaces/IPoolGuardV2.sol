// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title IPoolGuardV2
/// @notice The public marks other contracts read, and the two calls the pool tester makes.
interface IPoolGuardV2 {
    /// @notice A pool's mark.
    /// @param status 0 open, 1 small cap, 2 narrowed, 3 blocked. A pool nobody reported or reopened reads 2.
    /// @param markedAt Block time of the mark in force. 0 while the pool was never reported, and 0 after a reopen.
    /// @param lastChangeAt Block time at which the newest callback about the pool arrived. 0 if none did.
    /// @param change Number of the newest change Reactive reported (the hook counts them from 1).
    /// @param originBlock Block of the change behind the mark in force.
    /// @param reason Kind of that change, for example "fee_changed".
    /// @param originTx Transaction of that change.
    struct Mark {
        uint8 status;
        uint40 markedAt;
        uint40 lastChangeAt;
        uint64 change;
        uint64 originBlock;
        bytes32 reason;
        bytes32 originTx;
    }

    function statusOf(bytes32 poolId) external view returns (uint8);
    function markOf(bytes32 poolId) external view returns (Mark memory);
    function stableSeconds() external view returns (uint40);

    /// @notice Clears a narrowed pool's mark after its test passed. Only the tester.
    function reopenTested(bytes32 poolId, uint64 change) external;

    /// @notice Narrows a pool whose change Reactive has not reported. Only the tester.
    function markUnreported(bytes32 poolId) external;
}
