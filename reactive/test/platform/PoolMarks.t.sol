// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";

import {PoolMarks} from "../../src/platform/PoolMarks.sol";
import {IPoolGuardV2} from "../../src/platform/interfaces/IPoolGuardV2.sol";

contract Marks is PoolMarks {
    constructor(address owner_, uint40 stableSeconds_) PoolMarks(owner_, stableSeconds_) {}

    function report(bytes32 poolId, uint8 status, uint64 change, bytes32 originTx) external {
        _report(poolId, status, "fee_changed", change, 777, originTx);
    }
}

contract PoolMarksTest is Test {
    uint40 constant STABLE = 60;
    bytes32 constant POOL = keccak256("pool");
    bytes32 constant TX1 = keccak256("tx1");
    bytes32 constant TX2 = keccak256("tx2");

    Marks marks;
    address operator = makeAddr("operator");
    address tester = makeAddr("tester");
    address stranger = makeAddr("stranger");

    function setUp() public {
        vm.warp(1_764_600_000);
        marks = new Marks(operator, STABLE);
        vm.prank(operator);
        marks.setTester(tester);
    }

    function _reopenTested(uint64 change) internal {
        vm.prank(tester);
        marks.reopenTested(POOL, change);
    }

    // --- marking ---

    function test_unreportedPool_readsNarrowed() public view {
        assertEq(marks.statusOf(POOL), 2);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.status, 2);
        assertEq(m.markedAt, 0);
        assertEq(m.lastChangeAt, 0);
        assertEq(m.change, 0);
    }

    function test_firstReport_marksAndKeepsTheOrigin() public {
        vm.expectEmit(address(marks));
        emit PoolMarks.Marked(POOL, 2, 2, "fee_changed", 1, 777, TX1);
        marks.report(POOL, 2, 1, TX1);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.status, 2);
        assertEq(m.markedAt, block.timestamp);
        assertEq(m.lastChangeAt, block.timestamp);
        assertEq(m.change, 1);
        assertEq(m.originBlock, 777);
        assertEq(m.reason, "fee_changed");
        assertEq(m.originTx, TX1);
    }

    function test_firstReport_cannotLoosenTheClosedDefault() public {
        marks.report(POOL, 0, 1, TX1);
        assertEq(marks.statusOf(POOL), 2);
        marks.report(keccak256("other"), 1, 1, TX1);
        assertEq(marks.statusOf(keccak256("other")), 2);
    }

    function test_sameStatusAgain_keepsTheMarkButMovesTheClock() public {
        marks.report(POOL, 2, 1, TX1);
        uint256 markedAt = block.timestamp;
        skip(50);
        vm.expectEmit(address(marks));
        emit PoolMarks.MarkKept(POOL, 2, 2, "fee_changed", 2, 777, TX2);
        marks.report(POOL, 2, 2, TX2);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.markedAt, markedAt);
        assertEq(m.originTx, TX1, "the mark in force is still the first one");
        assertEq(m.lastChangeAt, block.timestamp);
        assertEq(m.change, 2);

        // 60 seconds count from the second report, not from the mark.
        skip(STABLE - 1);
        vm.prank(tester);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.NotStable.selector, POOL, block.timestamp + 1));
        marks.reopenTested(POOL, 2);
        skip(1);
        _reopenTested(2);
        assertEq(marks.statusOf(POOL), 0);
    }

    function test_statusAboveBlocked_readsAsBlocked() public {
        marks.report(POOL, 255, 1, TX1);
        assertEq(marks.statusOf(POOL), 3);
    }

    /// @dev The whole rule: without a reopen, a status never goes down, whatever the reports say and in any order.
    function testFuzz_reportsOnlyTighten(uint8[16] memory statuses, uint64[16] memory changes, uint16[16] memory waits)
        public
    {
        uint8 last = 2;
        uint64 highest;
        for (uint256 i; i < 16; i++) {
            skip(waits[i]);
            marks.report(POOL, statuses[i], changes[i], bytes32(i + 1));
            uint8 now_ = marks.statusOf(POOL);
            assertGe(now_, last);
            assertLe(now_, 3);
            last = now_;
            if (changes[i] > highest) highest = changes[i];
            IPoolGuardV2.Mark memory m = marks.markOf(POOL);
            assertEq(m.change, highest, "never moves back");
            assertEq(m.lastChangeAt, block.timestamp, "every report moves the clock");
        }
    }

    // --- reopening after a test ---

    function test_reopenTested_clearsTheMarkAndKeepsTheHistory() public {
        marks.report(POOL, 2, 3, TX1);
        uint256 reportedAt = block.timestamp;
        skip(STABLE);
        vm.expectEmit(address(marks));
        emit PoolMarks.Reopened(POOL, 2, 3, true, tester, TX1);
        _reopenTested(3);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.status, 0);
        assertEq(m.markedAt, 0);
        assertEq(m.lastChangeAt, reportedAt);
        assertEq(m.change, 3);
        assertEq(m.originTx, 0);

        // The next change marks it again.
        vm.expectEmit(address(marks));
        emit PoolMarks.Marked(POOL, 0, 2, "fee_changed", 4, 777, TX2);
        marks.report(POOL, 2, 4, TX2);
        assertEq(marks.statusOf(POOL), 2);
    }

    function test_reopenTested_onlyTheTester() public {
        marks.report(POOL, 2, 1, TX1);
        skip(STABLE);
        address[3] memory callers = [operator, stranger, address(this)];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(PoolMarks.NotTester.selector);
            marks.reopenTested(POOL, 1);
            vm.prank(callers[i]);
            vm.expectRevert(PoolMarks.NotTester.selector);
            marks.markUnreported(POOL);
        }
    }

    function test_reopenTested_needsTheNewestReportedChange() public {
        vm.startPrank(tester);
        // Never reported: 0 is not a change.
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.ChangeNotReported.selector, POOL, 0, 0));
        marks.reopenTested(POOL, 0);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.ChangeNotReported.selector, POOL, 1, 0));
        marks.reopenTested(POOL, 1);
        vm.stopPrank();

        marks.report(POOL, 2, 5, TX1);
        skip(STABLE);
        vm.startPrank(tester);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.ChangeNotReported.selector, POOL, 4, 5));
        marks.reopenTested(POOL, 4);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.ChangeNotReported.selector, POOL, 6, 5));
        marks.reopenTested(POOL, 6);
        vm.stopPrank();
    }

    function test_reopenTested_refusesBlockedAndOpenPools() public {
        marks.report(POOL, 3, 1, TX1);
        skip(STABLE);
        vm.prank(tester);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.OperatorOnly.selector, POOL));
        marks.reopenTested(POOL, 1);

        vm.prank(operator);
        marks.reopen(POOL);
        vm.prank(tester);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.NotMarked.selector, POOL));
        marks.reopenTested(POOL, 1);
    }

    /// @dev A callback that was on its way when the pool reopened: the pool closes again and has to be still again.
    function test_callbackAfterTheReopen_closesThePoolAgain() public {
        marks.report(POOL, 2, 1, TX1);
        skip(STABLE);
        _reopenTested(1);
        skip(1);
        marks.report(POOL, 2, 2, TX2);
        assertEq(marks.statusOf(POOL), 2);
        vm.prank(tester);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.NotStable.selector, POOL, block.timestamp + STABLE));
        marks.reopenTested(POOL, 2);
        // A test of the state before that change is worth nothing now.
        skip(STABLE);
        vm.prank(tester);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.ChangeNotReported.selector, POOL, 1, 2));
        marks.reopenTested(POOL, 1);
    }

    function test_aLateOlderReport_stillTightens() public {
        marks.report(POOL, 2, 2, TX2);
        skip(STABLE);
        _reopenTested(2);
        marks.report(POOL, 2, 1, TX1);
        assertEq(marks.statusOf(POOL), 2);
        assertEq(marks.markOf(POOL).change, 2);
    }

    // --- a change Reactive did not report ---

    function test_markUnreported_narrowsAndWaitsForReactive() public {
        marks.report(POOL, 2, 1, TX1);
        skip(STABLE);
        _reopenTested(1);
        skip(10);
        vm.expectEmit(address(marks));
        emit PoolMarks.Marked(POOL, 0, 2, "unreported_change", 1, block.number, 0);
        vm.prank(tester);
        marks.markUnreported(POOL);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.status, 2);
        assertEq(m.change, 1, "only Reactive moves it");
        assertEq(m.lastChangeAt, block.timestamp);
        assertEq(m.reason, marks.UNREPORTED_CHANGE());
    }

    function test_markUnreported_neverLoosens() public {
        marks.report(POOL, 3, 1, TX1);
        vm.prank(tester);
        marks.markUnreported(POOL);
        assertEq(marks.statusOf(POOL), 3);
        vm.prank(tester);
        marks.markUnreported(keccak256("unknown"));
        assertEq(marks.statusOf(keccak256("unknown")), 2);
    }

    /// @dev Reactive's report says which change narrowed the pool. Once it comes, the placeholder gives way, so the mark
    ///      names the real transaction; the time the pool was narrowed and the number of the change stay true.
    function test_reportAfterTheFlag_namesTheRealChange() public {
        marks.report(POOL, 2, 1, TX1);
        skip(STABLE);
        _reopenTested(1);
        skip(10);
        vm.prank(tester);
        marks.markUnreported(POOL);
        uint40 flaggedAt = marks.markOf(POOL).markedAt;
        skip(5);
        marks.report(POOL, 2, 2, TX2);

        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.status, 2);
        assertEq(m.change, 2);
        assertEq(m.markedAt, flaggedAt, "narrowed when it was flagged");
        assertEq(m.originTx, TX2);
        assertTrue(m.reason != marks.UNREPORTED_CHANGE());
        skip(STABLE);
        vm.expectEmit(address(marks));
        emit PoolMarks.Reopened(POOL, 2, 2, true, tester, TX2);
        _reopenTested(2);
    }

    /// @dev A late report of an older change says nothing about the change that went unreported.
    function test_lateOlderReportAfterTheFlag_keepsThePlaceholder() public {
        marks.report(POOL, 2, 2, TX2);
        skip(STABLE);
        _reopenTested(2);
        skip(10);
        vm.prank(tester);
        marks.markUnreported(POOL);
        marks.report(POOL, 2, 1, TX1);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.reason, marks.UNREPORTED_CHANGE());
        assertEq(m.originTx, bytes32(0));
        assertEq(m.change, 2);
    }

    /// @dev The change that went unreported is newer than the last reported one. A second report of the last reported
    ///      change (a duplicate) says nothing about it.
    function test_duplicateReportAfterTheFlag_keepsThePlaceholder() public {
        marks.report(POOL, 2, 2, TX2);
        skip(STABLE);
        _reopenTested(2);
        skip(10);
        vm.prank(tester);
        marks.markUnreported(POOL);
        marks.report(POOL, 2, 2, TX2);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.reason, marks.UNREPORTED_CHANGE());
        assertEq(m.originTx, bytes32(0));
    }

    /// @dev A report that tightens further (a blocked pool) still writes its own origin.
    function test_tighterReportAfterTheFlag_isItsOwnMark() public {
        marks.report(POOL, 2, 1, TX1);
        skip(STABLE);
        _reopenTested(1);
        vm.prank(tester);
        marks.markUnreported(POOL);
        marks.report(POOL, 3, 2, TX2);
        IPoolGuardV2.Mark memory m = marks.markOf(POOL);
        assertEq(m.status, 3);
        assertEq(m.originTx, TX2);
    }

    // --- the operator ---

    function test_reopen_isTheOperatorsEmergency() public {
        marks.report(POOL, 3, 1, TX1);
        vm.prank(stranger);
        vm.expectRevert(PoolMarks.NotOwner.selector);
        marks.reopen(POOL);
        vm.prank(tester);
        vm.expectRevert(PoolMarks.NotOwner.selector);
        marks.reopen(POOL);

        vm.expectEmit(address(marks));
        emit PoolMarks.Reopened(POOL, 3, 1, false, operator, TX1);
        vm.prank(operator);
        marks.reopen(POOL);
        assertEq(marks.statusOf(POOL), 0);
        assertEq(marks.markOf(POOL).lastChangeAt, block.timestamp, "the clock stays");

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolMarks.NotMarked.selector, POOL));
        marks.reopen(POOL);
    }

    function test_reopen_ofAPoolNeverReported_doesNotReportIt() public {
        vm.prank(operator);
        marks.reopen(POOL);
        assertEq(marks.statusOf(POOL), 0);
        assertEq(marks.markOf(POOL).change, 0, "GuardedSwap still sees no report");
    }

    function test_setTester_onceByTheOwner() public {
        Marks fresh = new Marks(operator, STABLE);
        vm.prank(stranger);
        vm.expectRevert(PoolMarks.NotOwner.selector);
        fresh.setTester(stranger);
        vm.startPrank(operator);
        vm.expectRevert(PoolMarks.ZeroAddress.selector);
        fresh.setTester(address(0));
        vm.expectEmit(address(fresh));
        emit PoolMarks.TesterSet(tester);
        fresh.setTester(tester);
        vm.expectRevert(PoolMarks.TesterAlreadySet.selector);
        fresh.setTester(stranger);
        vm.stopPrank();
        assertEq(fresh.tester(), tester);
    }

    /// @dev Between the deployment and setTester nobody is the tester, the zero address included.
    function test_beforeSetTester_nobodyReopens() public {
        Marks fresh = new Marks(operator, STABLE);
        fresh.report(POOL, 2, 1, TX1);
        skip(STABLE);
        vm.prank(stranger);
        vm.expectRevert(PoolMarks.NotTester.selector);
        fresh.reopenTested(POOL, 1);
    }

    function test_ownership_takesTwoSteps() public {
        vm.prank(stranger);
        vm.expectRevert(PoolMarks.NotOwner.selector);
        marks.transferOwnership(stranger);
        vm.prank(operator);
        marks.transferOwnership(stranger);
        assertEq(marks.owner(), operator);
        vm.prank(tester);
        vm.expectRevert(PoolMarks.NotPendingOwner.selector);
        marks.acceptOwnership();
        vm.prank(stranger);
        marks.acceptOwnership();
        assertEq(marks.owner(), stranger);
        assertEq(marks.pendingOwner(), address(0));
        vm.prank(operator);
        vm.expectRevert(PoolMarks.NotOwner.selector);
        marks.reopen(POOL);
    }

    function test_constructor_rejectsZeroOwner() public {
        vm.expectRevert(PoolMarks.ZeroAddress.selector);
        new Marks(address(0), STABLE);
    }
}
