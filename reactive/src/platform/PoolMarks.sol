// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolGuardV2} from "./interfaces/IPoolGuardV2.sol";

/// @title PoolMarks
/// @notice The public marks and their rules. PoolGuardV2 adds the one way in for Reactive's callbacks.
/// @dev Rules:
///      - Marks only tighten. A report that asks for the same or a looser status changes only the pool's clock.
///      - A pool nobody reported reads as narrowed, so a new pool starts narrowed even before its first report.
///      - A narrowed pool reopens when the tester says its test passed, and only if the change it tested is the newest
///        one reported and the pool has been still for `stableSeconds`. The clock here is the arrival of Reactive's
///        callbacks, not anything the pool says. A blocked pool reopens only by the owner.
abstract contract PoolMarks is IPoolGuardV2 {
    /// @notice Statuses, loosest to tightest. The same numbers as the router's 2-bit pool judgment.
    uint8 public constant OPEN = 0;
    uint8 public constant SMALL_CAP = 1;
    /// @notice "Narrowed": the router caps the pool at 0.1x its usual limit, and GuardedSwap refuses it.
    uint8 public constant NARROWED = 2;
    uint8 public constant BLOCKED = 3;

    bytes32 public constant UNREPORTED_CHANGE = "unreported_change";

    /// @dev `known` is false for a pool nobody reported or reopened: `status` is then 0 but reads as NARROWED.
    struct Stored {
        bool known;
        uint8 status;
        uint40 markedAt;
        uint40 lastChangeAt;
        uint64 change;
        uint64 originBlock;
        bytes32 reason;
        bytes32 originTx;
    }

    mapping(bytes32 poolId => Stored) private _marks;

    /// @notice How long a pool must be still before its test may reopen it, counted from the newest callback.
    uint40 public immutable stableSeconds;

    address public owner;
    address public pendingOwner;
    /// @notice The contract that may reopen narrowed pools. Set once by the owner.
    address public tester;

    /// @notice A pool was marked tighter, or reported for the first time (`oldStatus` is then 2, since an unreported
    ///         pool reads as narrowed). `originTx` is the pool change that caused it.
    event Marked(
        bytes32 indexed poolId,
        uint8 oldStatus,
        uint8 newStatus,
        bytes32 reason,
        uint64 change,
        uint256 originBlock,
        bytes32 indexed originTx
    );
    /// @notice A callback asked for a status no tighter than the current one: the status stays and the clock moved. A
    ///         mark made because a change went unreported takes this report's reason and origin.
    event MarkKept(
        bytes32 indexed poolId,
        uint8 status,
        uint8 requested,
        bytes32 reason,
        uint64 change,
        uint256 originBlock,
        bytes32 indexed originTx
    );
    /// @notice A pool was reopened. `originTx` is the change behind the mark that was cleared.
    /// @param by The tester, or the owner in an emergency.
    /// @param tested True if it passed the on-chain test.
    event Reopened(
        bytes32 indexed poolId,
        uint8 oldStatus,
        uint64 change,
        bool tested,
        address indexed by,
        bytes32 indexed originTx
    );
    event TesterSet(address indexed tester);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error NotPendingOwner();
    error NotTester();
    error TesterAlreadySet();
    error ZeroAddress();
    error NotMarked(bytes32 poolId);
    /// @dev A blocked pool is reopened by the owner only.
    error OperatorOnly(bytes32 poolId);
    /// @dev The tested change is not the newest one reported.
    error ChangeNotReported(bytes32 poolId, uint64 tested, uint64 reported);
    error NotStable(bytes32 poolId, uint256 retryAt);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyTester() {
        if (msg.sender != tester) revert NotTester();
        _;
    }

    /// @param owner_ The account that may set the tester once and reopen pools in an emergency.
    /// @param stableSeconds_ How long a pool must be still before its test may reopen it.
    constructor(address owner_, uint40 stableSeconds_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        stableSeconds = stableSeconds_;
        emit OwnershipTransferred(address(0), owner_);
    }

    /// @notice Points this contract at its tester, once.
    function setTester(address tester_) external onlyOwner {
        if (tester != address(0)) revert TesterAlreadySet();
        if (tester_ == address(0)) revert ZeroAddress();
        tester = tester_;
        emit TesterSet(tester_);
    }

    /// @inheritdoc IPoolGuardV2
    /// @dev Leaves `change` as it is: the pool reopens only once Reactive itself reports the newest change.
    function markUnreported(bytes32 poolId) external onlyTester {
        Stored storage m = _marks[poolId];
        m.lastChangeAt = uint40(block.timestamp);
        _tighten(poolId, m, NARROWED, UNREPORTED_CHANGE, m.change, block.number, bytes32(0), false);
    }

    /// @inheritdoc IPoolGuardV2
    function reopenTested(bytes32 poolId, uint64 change) external onlyTester {
        Stored storage m = _marks[poolId];
        // A pool that was never reported has change 0, which no pool of the hook has.
        if (change == 0 || change != m.change) revert ChangeNotReported(poolId, change, m.change);
        if (m.status == BLOCKED) revert OperatorOnly(poolId);
        uint256 retryAt = uint256(m.lastChangeAt) + stableSeconds;
        if (block.timestamp < retryAt) revert NotStable(poolId, retryAt);
        _reopen(poolId, m, true);
    }

    /// @notice Emergency only: clears a pool's mark without a test. GuardedSwap still refuses the pool until Reactive
    ///         has reported its newest change.
    function reopen(bytes32 poolId) external onlyOwner {
        _reopen(poolId, _marks[poolId], false);
    }

    /// @inheritdoc IPoolGuardV2
    function statusOf(bytes32 poolId) public view returns (uint8) {
        Stored storage m = _marks[poolId];
        return m.known ? m.status : NARROWED;
    }

    /// @inheritdoc IPoolGuardV2
    function markOf(bytes32 poolId) external view returns (Mark memory) {
        Stored storage m = _marks[poolId];
        return Mark({
            status: m.known ? m.status : NARROWED,
            markedAt: m.markedAt,
            lastChangeAt: m.lastChangeAt,
            change: m.change,
            originBlock: m.originBlock,
            reason: m.reason,
            originTx: m.originTx
        });
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @dev One report from Reactive. Never reverts: a failed callback is still billed. A status above BLOCKED is read
    ///      as BLOCKED. A report that arrives late still tightens, and never moves `change` back.
    function _report(bytes32 poolId, uint8 status, bytes32 reason, uint64 change, uint256 originBlock, bytes32 originTx)
        internal
    {
        Stored storage m = _marks[poolId];
        m.lastChangeAt = uint40(block.timestamp);
        // Only a report of a change newer than the last reported one can be the change that went unreported.
        bool current = change > m.change;
        if (change > m.change) m.change = change;
        _tighten(poolId, m, status, reason, change, originBlock, originTx, current);
    }

    function _tighten(
        bytes32 poolId,
        Stored storage m,
        uint8 status,
        bytes32 reason,
        uint64 change,
        uint256 originBlock,
        bytes32 originTx,
        bool learn
    ) private {
        if (status > BLOCKED) status = BLOCKED;
        uint8 oldStatus = m.known ? m.status : NARROWED;
        if (m.known && status <= oldStatus) {
            // A mark made because a change went unreported learns what the report says, once it comes.
            if (learn && m.reason == UNREPORTED_CHANGE) _setOrigin(m, reason, originBlock, originTx);
            emit MarkKept(poolId, oldStatus, status, reason, change, originBlock, originTx);
            return;
        }
        if (status < oldStatus) status = oldStatus;
        m.known = true;
        m.status = status;
        m.markedAt = uint40(block.timestamp);
        _setOrigin(m, reason, originBlock, originTx);
        emit Marked(poolId, oldStatus, status, reason, change, originBlock, originTx);
    }

    function _setOrigin(Stored storage m, bytes32 reason, uint256 originBlock, bytes32 originTx) private {
        m.originBlock = originBlock > type(uint64).max ? type(uint64).max : uint64(originBlock);
        m.reason = reason;
        m.originTx = originTx;
    }

    function _reopen(bytes32 poolId, Stored storage m, bool tested) private {
        uint8 oldStatus = m.known ? m.status : NARROWED;
        if (oldStatus == OPEN) revert NotMarked(poolId);
        bytes32 originTx = m.originTx;
        m.known = true;
        m.status = OPEN;
        m.markedAt = 0;
        m.originBlock = 0;
        m.reason = 0;
        m.originTx = 0;
        emit Reopened(poolId, oldStatus, m.change, tested, msg.sender, originTx);
    }
}
