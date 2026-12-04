// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {AbstractCallback} from "@reactive/src/base/AbstractCallback.sol";
import {AbstractPayer} from "@reactive/src/base/AbstractPayer.sol";
import {IPayable} from "@reactive/src/interfaces/IPayable.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";

import {PoolMarks} from "@platform/PoolMarks.sol";
import {IPoolGuardV2} from "@platform/interfaces/IPoolGuardV2.sol";
import {PoolGuardV2} from "../../src/platform/PoolGuardV2.sol";
import {PoolReflexV2} from "../../src/platform/PoolReflexV2.sol";
import {MockCallbackProxy, MockSystem} from "../mocks/ReactiveMocks.sol";

/// @notice The part of the system contract that keeps debts. `refusing` makes it refuse payments.
contract MockDebts {
    mapping(address account => uint256) public debts;
    bool public refusing;
    bool public broken;

    function setDebt(address account, uint256 amount) external {
        debts[account] = amount;
    }

    function setRefusing(bool refusing_) external {
        refusing = refusing_;
    }

    function setBroken(bool broken_) external {
        broken = broken_;
    }

    function debt(address account) external view returns (uint256) {
        require(!broken, "broken");
        return debts[account];
    }

    receive() external payable {
        require(!refusing, "refused");
        debts[msg.sender] -= msg.value;
    }
}

/// @dev One EVM stands in for both chains: MockSystem plays Reactive's system contract, MockCallbackProxy plays the
///      Base Sepolia callback proxy.
contract PlatformReflexTest is Test {
    address payable constant SYSTEM = payable(0x8888888888888888888888888888888888888888);
    uint256 constant REACTIVE_IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;
    uint256 constant BASE_SEPOLIA = 84532;
    uint40 constant STABLE = 60;
    bytes32 constant POOL = keccak256("pool");
    bytes32 constant TX = keccak256("change tx");
    uint256 constant TOPIC0 = 0x719d34036e3cda423e88e21063081d5e8cb30c72869afe9334f8872755a3e289;

    address hook = makeAddr("hook");
    address owner = makeAddr("owner");
    address tester = makeAddr("tester");
    MockSystem system;
    MockCallbackProxy proxy;
    PoolReflexV2 reflex;
    PoolGuardV2 guard;

    function setUp() public {
        vm.warp(1_764_600_000);
        vm.etch(SYSTEM, address(new MockSystem()).code);
        system = MockSystem(SYSTEM);
        proxy = new MockCallbackProxy();
        reflex = new PoolReflexV2(BASE_SEPOLIA, hook, BASE_SEPOLIA, owner);
        guard = new PoolGuardV2(IPayable(payable(address(proxy))), address(reflex), owner, STABLE);
        vm.startPrank(owner);
        reflex.setGuard(address(guard));
        guard.setTester(tester);
        vm.stopPrank();
    }

    function _log(bytes32 poolId, uint64 change, uint24 oldFee, uint24 newFee)
        internal
        view
        returns (IReactive.LogRecord memory log_)
    {
        log_.chainId = BASE_SEPOLIA;
        log_.contractAddress = hook;
        log_.topic0 = TOPIC0;
        log_.topic1 = uint256(poolId);
        log_.topic2 = change;
        log_.data = abi.encode(oldFee, newFee);
        log_.blockNumber = 63_531_756;
        log_.txHash = uint256(TX);
    }

    function _react(IReactive.LogRecord memory log_) internal {
        vm.prank(SYSTEM);
        reflex.react(log_);
    }

    function _deliverLast() internal returns (bool ok) {
        (ok,) = proxy.deliver(address(reflex), system.request(system.requestCount() - 1));
    }

    // --- from the event to the mark ---

    function test_subscribesToEveryPoolsFeeUpdated() public view {
        assertEq(system.subscriptionCount(), 1);
        (uint256 c, address a, uint256 t0, uint256 t1, uint256 t2, uint256 t3) = system.subscriptions(0);
        assertEq(c, BASE_SEPOLIA);
        assertEq(a, hook);
        assertEq(t0, TOPIC0);
        assertEq(t0, uint256(keccak256("FeeUpdated(bytes32,uint64,uint24,uint24)")));
        assertEq(t1, REACTIVE_IGNORE);
        assertEq(t2, REACTIVE_IGNORE);
        assertEq(t3, REACTIVE_IGNORE);
    }

    function test_openingAPool_isMarked() public {
        vm.expectEmit(address(reflex));
        emit PoolReflexV2.Reflex(POOL, "fee_changed", 2, 1, 0, 500, 63_531_756, TX);
        _react(_log(POOL, 1, 0, 500));

        ISystemContract.CallbackConfiguration_V_1_0 memory c = system.request(0);
        assertEq(c.chainId, BASE_SEPOLIA);
        assertEq(c.recipient, address(guard));
        assertEq(c.gasLimit, 400_000);
        assertEq(
            c.payload,
            abi.encodeCall(PoolGuardV2.mark, (address(0), POOL, uint8(2), bytes32("fee_changed"), 1, 63_531_756, TX))
        );

        vm.expectEmit(address(guard));
        emit PoolMarks.Marked(POOL, 2, 2, "fee_changed", 1, 63_531_756, TX);
        assertTrue(_deliverLast());
        IPoolGuardV2.Mark memory m = guard.markOf(POOL);
        assertEq(m.status, 2);
        assertEq(m.change, 1);
        assertEq(m.originBlock, 63_531_756);
        assertEq(m.originTx, TX);
    }

    function test_everyPoolIsWatched_withTheSameSubscription() public {
        for (uint256 i = 1; i <= 5; i++) {
            _react(_log(bytes32(i), uint64(i), 500, 600));
            assertTrue(_deliverLast());
            assertEq(guard.markOf(bytes32(i)).change, i);
        }
    }

    function testFuzz_anyChange_isReportedAsItIs(bytes32 poolId, uint64 change, uint24 oldFee, uint24 newFee) public {
        _react(_log(poolId, change, oldFee, newFee));
        assertTrue(_deliverLast());
        assertEq(guard.markOf(poolId).change, change);
        assertEq(guard.statusOf(poolId), 2);
    }

    function test_puttingTheFeeBack_isOneMoreReport() public {
        _react(_log(POOL, 2, 500, 100_000));
        assertTrue(_deliverLast());
        skip(30);
        _react(_log(POOL, 3, 100_000, 500));
        vm.expectEmit(address(guard));
        emit PoolMarks.MarkKept(POOL, 2, 2, "fee_changed", 3, 63_531_756, TX);
        assertTrue(_deliverLast());
        assertEq(guard.statusOf(POOL), 2);
        assertEq(guard.markOf(POOL).lastChangeAt, block.timestamp);
    }

    function test_react_ignoresOtherEventsContractsAndChains() public {
        IReactive.LogRecord memory log_ = _log(POOL, 1, 0, 500);
        log_.topic0 = uint256(keccak256("FeeUpdated(bytes32,uint24,uint24)"));
        _react(log_);
        log_ = _log(POOL, 1, 0, 500);
        log_.contractAddress = makeAddr("otherHook");
        _react(log_);
        log_ = _log(POOL, 1, 0, 500);
        log_.chainId = 1;
        _react(log_);
        assertEq(system.requestCount(), 0);
    }

    function test_react_onlyTheSystem() public {
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), SYSTEM));
        reflex.react(_log(POOL, 1, 0, 500));
    }

    function test_reflexTable() public view {
        bytes32[4] memory blocks =
            [bytes32("code_changed"), "token_code_changed", "implementation_changed", "sell_reverted"];
        bytes32[4] memory narrows =
            [bytes32("owner_changed"), "fee_changed", "reserve_below_band", "round_trip_loss_up"];
        for (uint256 i; i < 4; i++) {
            assertEq(reflex.reflexFor(blocks[i]), 3);
            assertEq(reflex.reflexFor(narrows[i]), 2);
        }
        assertEq(reflex.reflexFor("paused"), 0);
        assertEq(reflex.reflexFor("stale"), 0);
        assertEq(reflex.reflexFor("anything"), 0);
    }

    // --- setting up, once ---

    function test_setGuard_onceByTheOwner() public {
        PoolReflexV2 fresh = new PoolReflexV2(BASE_SEPOLIA, hook, BASE_SEPOLIA, owner);
        vm.expectRevert(PoolReflexV2.NotOwner.selector);
        fresh.setGuard(address(this));
        vm.startPrank(owner);
        vm.expectRevert(PoolReflexV2.ZeroAddress.selector);
        fresh.setGuard(address(0));
        vm.expectEmit(address(fresh));
        emit PoolReflexV2.GuardSet(address(guard));
        fresh.setGuard(address(guard));
        vm.expectRevert(PoolReflexV2.GuardAlreadySet.selector);
        fresh.setGuard(address(this));
        vm.stopPrank();
    }

    /// @dev Before setGuard a change is ignored, not answered to a wrong place: the pool stays closed.
    function test_beforeSetGuard_changesAreIgnored() public {
        PoolReflexV2 fresh = new PoolReflexV2(BASE_SEPOLIA, hook, BASE_SEPOLIA, owner);
        vm.prank(SYSTEM);
        fresh.react(_log(POOL, 1, 0, 500));
        assertEq(system.requestCount(), 0);
        assertEq(guard.statusOf(POOL), 2);
    }

    function test_constructors_rejectZeroAddresses() public {
        vm.expectRevert(PoolReflexV2.ZeroAddress.selector);
        new PoolReflexV2(BASE_SEPOLIA, address(0), BASE_SEPOLIA, owner);
        vm.expectRevert(PoolReflexV2.ZeroAddress.selector);
        new PoolReflexV2(BASE_SEPOLIA, hook, BASE_SEPOLIA, address(0));
        IPayable p = IPayable(payable(address(proxy)));
        vm.expectRevert(PoolMarks.ZeroAddress.selector);
        new PoolGuardV2(IPayable(payable(address(0))), address(reflex), owner, STABLE);
        vm.expectRevert(PoolMarks.ZeroAddress.selector);
        new PoolGuardV2(p, address(0), owner, STABLE);
        vm.expectRevert(PoolMarks.ZeroAddress.selector);
        new PoolGuardV2(p, address(reflex), address(0), STABLE);
    }

    // --- who may write a mark ---

    function test_mark_onlyTheProxy() public {
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), address(proxy)));
        guard.mark(address(reflex), POOL, 2, "fee_changed", 1, 1, TX);
    }

    /// @dev Anyone can deploy a reactive contract that asks the same proxy for a callback to PoolGuardV2. The proxy
    ///      writes the asker's address over the first argument, so none of the calls below do anything.
    function testFuzz_callbacksAskedByOthers_doNothing(address asker) public {
        vm.assume(asker != address(reflex) && uint160(asker) > 1 ether);
        vm.deal(address(guard), 1 ether);
        bytes[8] memory payloads = [
            abi.encodeCall(PoolGuardV2.mark, (address(reflex), POOL, uint8(3), bytes32("fee_changed"), 9, 1, TX)),
            abi.encodeCall(guard.pay, (1 ether)),
            abi.encodeCall(guard.reopen, (POOL)),
            abi.encodeCall(guard.reopenTested, (POOL, 1)),
            abi.encodeCall(guard.markUnreported, (POOL)),
            abi.encodeCall(guard.setTester, (asker)),
            abi.encodeCall(guard.transferOwnership, (asker)),
            abi.encodeWithSelector(bytes4(0xdeadbeef), asker)
        ];
        for (uint256 i; i < payloads.length; i++) {
            ISystemContract.CallbackConfiguration_V_1_0 memory c = ISystemContract.CallbackConfiguration_V_1_0({
                chainId: BASE_SEPOLIA, recipient: address(guard), gasLimit: 1_000_000, payload: payloads[i]
            });
            (bool ok,) = proxy.deliver(asker, c);
            assertFalse(ok);
        }
        assertEq(guard.markOf(POOL).change, 0);
        assertEq(guard.owner(), owner);
        assertEq(guard.pendingOwner(), address(0));
        assertEq(address(guard).balance, 1 ether);
    }

    function test_mark_byAnotherReactiveContract_reverts() public {
        address other = makeAddr("other");
        vm.prank(address(proxy));
        vm.expectRevert(abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, other, address(reflex)));
        guard.mark(other, POOL, 2, "fee_changed", 1, 1, TX);
    }

    /// @dev A callback must fit its gas limit in the worst case: a pool's first mark writes the most storage.
    function test_callbackGas_fitsWithRoom() public {
        _react(_log(POOL, type(uint64).max, 0, 500));
        ISystemContract.CallbackConfiguration_V_1_0 memory c = system.request(0);
        c.gasLimit = 130_000 + 180_000; // well under the 400k limit, the proxy's own 130k included
        (bool ok,) = proxy.deliver(address(reflex), c);
        assertTrue(ok);
    }

    function test_pay_andCoverDebt() public {
        vm.deal(address(guard), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, address(this), address(proxy)));
        guard.pay(1);
        vm.prank(address(proxy));
        guard.pay(0.4 ether);
        assertEq(address(proxy).balance, 0.4 ether);
        guard.coverDebt(); // the proxy says nothing is owed
        assertEq(address(guard).balance, 0.6 ether);
    }

    // --- the watch comes back by itself after running dry ---

    function _debts() internal returns (MockDebts debts) {
        vm.etch(SYSTEM, address(new MockDebts()).code);
        return MockDebts(SYSTEM);
    }

    function _send(uint256 amount, uint256 gasLimit) internal returns (bool ok) {
        vm.deal(address(this), amount);
        (ok,) = address(reflex).call{value: amount, gas: gasLimit}("");
    }

    function test_arrivingLreact_paysDebt() public {
        MockDebts debts = _debts();
        debts.setDebt(address(reflex), 5);
        assertTrue(_send(3, 1_000_000));
        assertEq(debts.debt(address(reflex)), 2, "what there is goes first");
        assertTrue(_send(10, 1_000_000));
        assertEq(debts.debt(address(reflex)), 0);
        assertEq(address(reflex).balance, 8);
        assertTrue(_send(1, 1_000_000));
        assertEq(address(reflex).balance, 9, "no debt: it stays");
    }

    function testFuzz_arrivingLreact_neverReverts(
        uint96 amount,
        uint96 owed,
        uint32 gasLimit,
        bool refusing,
        bool broken
    ) public {
        gasLimit = uint32(bound(gasLimit, 2_300, type(uint32).max)); // what a plain transfer brings
        MockDebts debts = _debts();
        debts.setDebt(address(reflex), owed);
        debts.setRefusing(refusing);
        debts.setBroken(broken);
        assertTrue(_send(amount, gasLimit));
        debts.setBroken(false);
        assertEq(address(reflex).balance + (owed - debts.debt(address(reflex))), amount, "nothing is lost");
    }
}
