// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";

import {IOpenFeeHook} from "./interfaces/IOpenFeeHook.sol";
import {IWatchTank} from "./WatchTank.sol";

/// @title OpenFeeHook
/// @notice Uniswap v4 hook on which anyone opens an ETH/USDC pool and then changes that pool's LP fee. Every fee, the
///         first one included, is announced by one numbered `FeeUpdated`, which Reactive Network watches.
/// @dev Why owners are exact:
///      - A pool on this hook can only be made by `openPool`. The PoolManager skips a hook's own callbacks when the
///        hook is the caller, so `beforeInitialize` runs for everyone else and always reverts.
///      - The hook picks the tick spacing, one more for each pool, so a pool key is never chosen by a caller and
///        nobody can open another person's pool first. The owner is `msg.sender` and never changes.
///      Only ETH and one fixed token (USDC) can be traded, so a hostile token cannot get in. The hook holds nothing:
///      the watch fee goes on to the tank in the same call.
contract OpenFeeHook is BaseHook, IOpenFeeHook {
    using LPFeeLibrary for uint24;
    using StateLibrary for IPoolManager;

    /// @dev Two slots.
    struct Pool {
        address owner;
        int24 tickSpacing;
        uint64 change;
        uint64 lastChangeAt;
        uint64 openedAtBlock;
    }

    /// @notice One pool as `pools` returns it.
    struct PoolView {
        bytes32 poolId;
        PoolKey key;
        address owner;
        uint64 change;
        uint64 lastChangeAt;
        uint64 openedAtBlock;
        uint24 fee;
    }

    /// @notice Tick spacing of the first pool; each later pool gets one more.
    int24 public constant FIRST_TICK_SPACING = 60;
    /// @notice Most pools one `pools` call returns.
    uint256 public constant MAX_PAGE = 50;

    /// @inheritdoc IOpenFeeHook
    address public immutable usdc;
    /// @notice Pays for one reaction and one mark. Sent with `openPool` and `setFee`, exactly.
    uint256 public immutable watchFee;
    /// @notice Where the watch fees go.
    IWatchTank public immutable tank;

    bytes32[] private _poolIds;
    mapping(bytes32 poolId => Pool) private _pools;

    /// @notice A pool was opened. Its first `FeeUpdated` comes in the same transaction.
    event PoolOpened(
        bytes32 indexed poolId, address indexed owner, int24 tickSpacing, uint160 sqrtPriceX96, uint24 fee
    );
    /// @notice A pool's LP fee changed, or the pool got its first fee (`change == 1`, `oldFee == 0`).
    /// @param change The pool's change number: 1 for the opening, then one more each time.
    /// @param oldFee The fee before, in hundredths of a bip (500 = 0.05%).
    /// @param newFee The fee after.
    event FeeUpdated(bytes32 indexed poolId, uint64 indexed change, uint24 oldFee, uint24 newFee);

    /// @dev Pools on this hook are made by `openPool` only.
    error OpenThroughHook();
    /// @dev The caller does not own the pool.
    error NotPoolOwner(bytes32 poolId, address caller);
    /// @dev This hook did not open the pool.
    error UnknownPool(bytes32 poolId);
    /// @dev The value sent is not the watch fee.
    error WrongWatchFee(uint256 sent, uint256 required);
    /// @dev A pool is opened with a fee above 0, so its first event is a change from 0.
    error ZeroFee();
    /// @dev The new fee equals the current fee.
    error FeeUnchanged(uint24 fee);
    /// @dev Every tick spacing is taken.
    error NoPoolsLeft();
    /// @dev A constructor address is zero.
    error ZeroAddress();

    constructor(IPoolManager poolManager_, address usdc_, IWatchTank tank_, uint256 watchFee_) BaseHook(poolManager_) {
        if (usdc_ == address(0) || address(tank_) == address(0)) revert ZeroAddress();
        usdc = usdc_;
        tank = tank_;
        watchFee = watchFee_;
    }

    /// @inheritdoc BaseHook
    function getHookPermissions() public pure override returns (Hooks.Permissions memory permissions) {
        permissions.beforeInitialize = true;
    }

    /// @notice Opens an ETH/USDC pool owned by the caller. Send exactly `watchFee`.
    /// @dev The pool reads as narrowed on PoolGuard from the start, so nothing routes through it until its test passes.
    /// @param sqrtPriceX96 Starting price, USDC units per wei as a Q64.96 square root.
    /// @param fee Starting LP fee in hundredths of a bip, above 0 and at most 1_000_000.
    function openPool(uint160 sqrtPriceX96, uint24 fee) external payable returns (bytes32 poolId, int24 tickSpacing) {
        if (fee == 0) revert ZeroFee();
        uint256 spacing = uint256(uint24(FIRST_TICK_SPACING)) + _poolIds.length;
        if (spacing > uint256(uint24(TickMath.MAX_TICK_SPACING))) revert NoPoolsLeft();
        tickSpacing = int24(uint24(spacing));

        PoolKey memory key = _key(tickSpacing);
        poolId = PoolId.unwrap(key.toId());
        _poolIds.push(poolId);
        _pools[poolId] = Pool({
            owner: msg.sender,
            tickSpacing: tickSpacing,
            change: 1,
            lastChangeAt: uint64(block.timestamp),
            openedAtBlock: uint64(block.number)
        });

        poolManager.initialize(key, sqrtPriceX96);
        poolManager.updateDynamicLPFee(key, fee);
        emit PoolOpened(poolId, msg.sender, tickSpacing, sqrtPriceX96, fee);
        emit FeeUpdated(poolId, 1, 0, fee);
        _forwardWatchFee();
    }

    /// @notice Changes the LP fee of a pool the caller owns. Send exactly `watchFee`.
    /// @param newFee The new fee in hundredths of a bip, at most 1_000_000 (100%).
    function setFee(bytes32 poolId, uint24 newFee) external payable {
        Pool storage pool = _pools[poolId];
        if (pool.change == 0) revert UnknownPool(poolId);
        if (pool.owner != msg.sender) revert NotPoolOwner(poolId, msg.sender);
        uint24 oldFee = feeOf(poolId);
        if (newFee == oldFee) revert FeeUnchanged(newFee);

        uint64 change = pool.change + 1;
        pool.change = change;
        pool.lastChangeAt = uint64(block.timestamp);
        poolManager.updateDynamicLPFee(_key(pool.tickSpacing), newFee);
        emit FeeUpdated(poolId, change, oldFee, newFee);
        _forwardWatchFee();
    }

    /// @inheritdoc IOpenFeeHook
    function keyOf(bytes32 poolId) public view returns (PoolKey memory) {
        Pool storage pool = _pools[poolId];
        if (pool.change == 0) revert UnknownPool(poolId);
        return _key(pool.tickSpacing);
    }

    /// @inheritdoc IOpenFeeHook
    function changeOf(bytes32 poolId) external view returns (uint64) {
        return _pools[poolId].change;
    }

    /// @inheritdoc IOpenFeeHook
    function lastChangeAt(bytes32 poolId) external view returns (uint64) {
        return _pools[poolId].lastChangeAt;
    }

    /// @inheritdoc IOpenFeeHook
    function feeOf(bytes32 poolId) public view returns (uint24 lpFee) {
        (,,, lpFee) = poolManager.getSlot0(PoolId.wrap(poolId));
    }

    /// @notice The account that opened the pool and may change its fee. Zero if this hook did not open it.
    function ownerOf(bytes32 poolId) external view returns (address) {
        return _pools[poolId].owner;
    }

    /// @notice How many pools this hook opened.
    function poolCount() external view returns (uint256) {
        return _poolIds.length;
    }

    /// @notice Pools in the order they were opened, from `start`, at most `MAX_PAGE` of them.
    function pools(uint256 start, uint256 count) external view returns (PoolView[] memory page) {
        uint256 total = _poolIds.length;
        if (start >= total) return new PoolView[](0);
        if (count > MAX_PAGE) count = MAX_PAGE;
        if (count > total - start) count = total - start;
        page = new PoolView[](count);
        for (uint256 i; i < count; i++) {
            bytes32 poolId = _poolIds[start + i];
            Pool storage pool = _pools[poolId];
            page[i] = PoolView({
                poolId: poolId,
                key: _key(pool.tickSpacing),
                owner: pool.owner,
                change: pool.change,
                lastChangeAt: pool.lastChangeAt,
                openedAtBlock: pool.openedAtBlock,
                fee: feeOf(poolId)
            });
        }
    }

    /// @dev Runs for every caller of `PoolManager.initialize` except this hook.
    function _beforeInitialize(address, PoolKey calldata, uint160) internal pure override returns (bytes4) {
        revert OpenThroughHook();
    }

    function _key(int24 tickSpacing) private view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(usdc),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: tickSpacing,
            hooks: IHooks(address(this))
        });
    }

    function _forwardWatchFee() private {
        if (msg.value != watchFee) revert WrongWatchFee(msg.value, watchFee);
        tank.deposit{value: msg.value}();
    }
}
