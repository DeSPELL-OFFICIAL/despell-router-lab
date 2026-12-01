// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolKey} from "v4-core/src/types/PoolKey.sol";

/// @title IOpenFeeHook
/// @notice What the rest of the platform reads from the hook.
interface IOpenFeeHook {
    /// @notice The token every pool trades against native ETH.
    function usdc() external view returns (address);

    /// @notice The pool's key. Reverts with `UnknownPool` if this hook did not open it.
    function keyOf(bytes32 poolId) external view returns (PoolKey memory);

    /// @notice How many times the pool's fee was set, counting its opening. 0 means this hook did not open the pool.
    function changeOf(bytes32 poolId) external view returns (uint64);

    /// @notice Block time of the pool's last fee change (its opening included).
    function lastChangeAt(bytes32 poolId) external view returns (uint64);

    /// @notice The LP fee the PoolManager charges now, in hundredths of a bip.
    function feeOf(bytes32 poolId) external view returns (uint24);
}
