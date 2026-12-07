// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolModifyLiquidityTestNoChecks} from "v4-core/src/test/PoolModifyLiquidityTestNoChecks.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

import {PlatformBase, TestGuard, MockProxy, MockFaucet} from "./PlatformBase.sol";
import {GuardedSwap} from "../../src/platform/GuardedSwap.sol";
import {OpenFeeHook} from "../../src/platform/OpenFeeHook.sol";
import {PoolTester} from "../../src/platform/PoolTester.sol";
import {WatchTank} from "../../src/platform/WatchTank.sol";

/// @notice Visitors, traders, attackers and Reactive's callbacks, in any order. Callbacks arrive late, out of order,
///         twice, or not at all.
contract PlatformHandler is Test {
    using StateLibrary for IPoolManager;

    struct Report {
        bytes32 poolId;
        uint64 change;
    }

    uint256 constant MAX_POOLS = 4;

    IPoolManager manager;
    OpenFeeHook hook;
    TestGuard guard;
    PoolTester tester;
    GuardedSwap swapper;
    WatchTank tank;
    MockERC20 usdc;
    MockProxy proxy;
    MockFaucet faucet;
    PoolModifyLiquidityTestNoChecks liquidityRouter;
    uint256 watchFee;

    address[3] public actors = [makeAddr("actor1"), makeAddr("actor2"), makeAddr("actor3")];
    bytes32[] public poolIds;
    Report[] public onTheWay;

    // What the platform must agree with.
    mapping(bytes32 poolId => address) public ownerOf;
    mapping(bytes32 poolId => uint24) public feeOf;
    mapping(bytes32 poolId => uint64) public changeOf;
    mapping(bytes32 poolId => uint64) public reportedOf;
    mapping(bytes32 poolId => uint256) public lastCallbackAt;
    mapping(bytes32 poolId => int256) public liquidityOf;
    uint256 public feesPaid;
    uint256 public strayEth;
    uint256 public strayUsdc;

    /// @notice Set to a description when something happened that must never happen.
    string public broken;

    // How often the interesting things happened.
    uint256 public reopened;
    uint256 public swapped;
    uint256 public refusedSwaps;
    uint256 public refusedReopens;
    uint256 public flagged;
    uint256 public tampered;

    constructor(
        IPoolManager manager_,
        OpenFeeHook hook_,
        TestGuard guard_,
        PoolTester tester_,
        GuardedSwap swapper_,
        WatchTank tank_,
        MockERC20 usdc_,
        PoolModifyLiquidityTestNoChecks liquidityRouter_
    ) {
        manager = manager_;
        hook = hook_;
        guard = guard_;
        tester = tester_;
        swapper = swapper_;
        tank = tank_;
        usdc = usdc_;
        proxy = MockProxy(address(tank_.callbackProxy()));
        faucet = MockFaucet(address(tank_.faucet()));
        liquidityRouter = liquidityRouter_;
        watchFee = hook_.watchFee();
        for (uint256 i; i < actors.length; i++) {
            vm.deal(actors[i], 1_000_000 ether);
            usdc_.mint(actors[i], 1e18);
            vm.startPrank(actors[i]);
            // Everyone has approved everything, so a hole in GuardedSwap would show.
            usdc_.approve(address(swapper_), type(uint256).max);
            usdc_.approve(address(liquidityRouter_), type(uint256).max);
            vm.stopPrank();
        }
    }

    /// @dev Marks loosen in `reopen` only. Every other action runs inside this check.
    modifier neverLoosens() {
        uint8[] memory before = _statuses();
        _;
        for (uint256 i; i < before.length; i++) {
            if (guard.statusOf(poolIds[i]) < before[i]) broken = "a mark loosened outside a passed test";
        }
    }

    // --- pool owners ---

    function open(uint256 actorSeed, uint24 fee) external neverLoosens {
        if (poolIds.length == MAX_POOLS) return;
        address actor = _actor(actorSeed);
        fee = uint24(bound(fee, 1, 20_000));
        vm.prank(actor);
        (bytes32 poolId,) = hook.openPool{value: watchFee}(TickMath.getSqrtPriceAtTick(-202230), fee);
        poolIds.push(poolId);
        ownerOf[poolId] = actor;
        _changed(poolId, fee);
        _liquidity(actor, poolId, 1e15);
    }

    function setFee(uint256 actorSeed, uint256 poolSeed, uint24 fee) external neverLoosens {
        if (poolIds.length == 0 || poolSeed % 2 == 0) return;
        bytes32 poolId = _pool(poolSeed);
        // Often the owner, sometimes anyone.
        address actor = actorSeed % 4 == 0 ? _actor(actorSeed >> 8) : ownerOf[poolId];
        fee = uint24(bound(fee, 0, 20_000));
        vm.prank(actor);
        try hook.setFee{value: watchFee}(poolId, fee) {
            if (actor != ownerOf[poolId]) broken = "someone changed another person's pool";
            _changed(poolId, fee);
        } catch {}
    }

    function addLiquidity(uint256 actorSeed, uint256 poolSeed, uint96 amount) external neverLoosens {
        if (poolIds.length == 0) return;
        _liquidity(_actor(actorSeed), _pool(poolSeed), int256(bound(amount, 1e10, 1e15)));
    }

    function removeAllLiquidity(uint256 poolSeed) external neverLoosens {
        if (poolIds.length == 0 || poolSeed % 3 != 0) return;
        bytes32 poolId = _pool(poolSeed >> 8);
        _liquidity(actors[0], poolId, -liquidityOf[poolId]);
    }

    // --- Reactive ---

    /// @dev Any report on the way arrives, in any order, and may arrive again later.
    function deliver(uint256 seed, bool again) external neverLoosens {
        if (onTheWay.length == 0) return;
        Report memory r = onTheWay[seed % onTheWay.length];
        if (!again) _drop(seed);
        guard.report(r.poolId, 2, r.change);
        if (r.change > reportedOf[r.poolId]) reportedOf[r.poolId] = r.change;
        lastCallbackAt[r.poolId] = block.timestamp;
    }

    /// @dev The usual way through: the newest report arrives, the pool is still, somebody tests it.
    function settle(uint256 actorSeed, uint256 poolSeed) external {
        if (poolIds.length == 0) return;
        bytes32 poolId = _pool(poolSeed);
        guard.report(poolId, 2, changeOf[poolId]);
        reportedOf[poolId] = changeOf[poolId];
        lastCallbackAt[poolId] = block.timestamp;
        skip(guard.stableSeconds());
        _reopen(_actor(actorSeed), poolId);
    }

    /// @dev A report is lost: no lREACT, or a callback that was never delivered.
    function lose(uint256 seed) external {
        if (onTheWay.length == 0 || seed % 4 != 0) return;
        _drop(seed >> 8);
    }

    function wait(uint256 seconds_) external {
        skip(bound(seconds_, 1, 150));
    }

    function breakTargets(bool proxyRefuses, bool faucetRefuses) external {
        proxy.setRefusing(proxyRefuses);
        faucet.setRefusing(faucetRefuses);
    }

    function topUp() external neverLoosens {
        if (address(tank).balance > 0) tank.topUp();
    }

    // --- anyone ---

    function reopen(uint256 actorSeed, uint256 poolSeed) external {
        if (poolIds.length == 0) return;
        _reopen(_actor(actorSeed), _pool(poolSeed));
    }

    function _reopen(address actor, bytes32 poolId) private {
        uint8[] memory before = _statuses();
        PoolTester.Report memory expected = tester.preview(poolId);
        vm.prank(actor);
        try tester.reopen(poolId) {
            reopened++;
            if (expected.outcome != PoolTester.Outcome.Passed) broken = "reopened against its own preview";
            if (feeOf[poolId] > tester.maxFee()) broken = "reopened above the fee limit";
            if (reportedOf[poolId] != changeOf[poolId]) broken = "reopened with an unreported change";
            if (block.timestamp < lastCallbackAt[poolId] + guard.stableSeconds()) broken = "reopened too early";
            if (liquidityOf[poolId] == 0) broken = "reopened an empty pool";
        } catch {
            refusedReopens++;
            if (expected.outcome == PoolTester.Outcome.Passed) broken = "refused against its own preview";
        }
        for (uint256 i; i < before.length; i++) {
            if (poolIds[i] != poolId && guard.statusOf(poolIds[i]) != before[i]) broken = "reopen moved another pool";
        }
    }

    function flagUnreported(uint256 poolSeed) external neverLoosens {
        if (poolIds.length == 0) return;
        _flag(_pool(poolSeed));
    }

    /// @dev The watch is down: a change is never reported, and after the wait anyone can narrow the pool.
    function silentChange(uint256 poolSeed, uint24 fee) external neverLoosens {
        if (poolIds.length == 0) return;
        bytes32 poolId = _pool(poolSeed);
        fee = uint24(bound(fee, 1, 20_000));
        if (fee == feeOf[poolId]) return;
        vm.prank(ownerOf[poolId]);
        hook.setFee{value: watchFee}(poolId, fee);
        _changed(poolId, fee);
        _drop(onTheWay.length - 1);
        skip(tester.unreportedAfter());
        bool open = guard.statusOf(poolId) == 0;
        _flag(poolId);
        if (open && guard.statusOf(poolId) != 2) broken = "a silent change could not be flagged";
    }

    function _flag(bytes32 poolId) private {
        bool due = changeOf[poolId] > reportedOf[poolId];
        try tester.flagUnreported(poolId) {
            flagged++;
            if (!due) broken = "flagged a pool with nothing unreported";
            lastCallbackAt[poolId] = block.timestamp;
        } catch {}
    }

    function swap(uint256 actorSeed, uint256 poolSeed, bool zeroForOne, uint128 amountIn) external neverLoosens {
        if (poolIds.length == 0) return;
        bytes32 poolId = _pool(poolSeed);
        address actor = _actor(actorSeed);
        amountIn = zeroForOne ? uint128(bound(amountIn, 1e12, 1 ether)) : uint128(bound(amountIn, 1e4, 1_000e6));
        (uint256[3] memory eth, uint256[3] memory usd) = _balances();
        PoolKey memory key = hook.keyOf(poolId);
        bool allowed = guard.statusOf(poolId) < 2 && reportedOf[poolId] == changeOf[poolId];
        vm.prank(actor);
        try swapper.swapExactIn{value: zeroForOne ? amountIn : 0}(key, zeroForOne, amountIn, 1, block.timestamp) {
            swapped++;
            if (!allowed) broken = "a swap went through a pool that was not open or had an unreported change";
            if (feeOf[poolId] > tester.maxFee()) broken = "a trader paid more than the fee limit";
        } catch {
            if (!allowed) refusedSwaps++;
        }
        (uint256[3] memory ethAfter, uint256[3] memory usdAfter) = _balances();
        for (uint256 i; i < actors.length; i++) {
            if (actors[i] == actor) {
                if (zeroForOne ? usdAfter[i] < usd[i] : ethAfter[i] < eth[i]) broken = "a trader paid both currencies";
            } else if (ethAfter[i] != eth[i] || usdAfter[i] != usd[i]) {
                broken = "a swap touched someone else's money";
            }
        }
    }

    function donate(uint256 actorSeed, uint96 eth, uint64 usd) external neverLoosens {
        address actor = _actor(actorSeed);
        eth = uint96(bound(eth, 0, 1 ether));
        usd = uint64(bound(usd, 0, 1_000e6));
        // Forced in, as a selfdestruct would.
        vm.deal(address(swapper), address(swapper).balance + eth);
        vm.prank(actor);
        usdc.transfer(address(swapper), usd);
        strayEth += eth;
        strayUsdc += usd;
    }

    /// @dev Everything an outsider could try directly. All of it reverts.
    function tamper(uint256 actorSeed, uint256 poolSeed, uint256 which) external neverLoosens {
        if (poolIds.length == 0) return;
        bytes32 poolId = _pool(poolSeed);
        PoolKey memory key = hook.keyOf(poolId);
        address target;
        bytes memory data;
        which %= 14;
        if (which == 0) (target, data) = (address(guard), abi.encodeCall(guard.reopen, (poolId)));
        if (which == 1) {
            (target, data) = (address(guard), abi.encodeCall(guard.reopenTested, (poolId, changeOf[poolId])));
        }
        if (which == 2) (target, data) = (address(guard), abi.encodeCall(guard.markUnreported, (poolId)));
        if (which == 3) (target, data) = (address(guard), abi.encodeCall(guard.setTester, (actors[0])));
        if (which == 4) (target, data) = (address(guard), abi.encodeCall(guard.transferOwnership, (actors[0])));
        if (which == 5) (target, data) = (address(guard), abi.encodeCall(guard.acceptOwnership, ()));
        if (which == 6) (target, data) = (address(tank), abi.encodeCall(tank.setTargets, (actors[0], actors[0])));
        if (which == 7) (target, data) = (address(manager), abi.encodeCall(manager.updateDynamicLPFee, (key, 1)));
        if (which == 8) {
            key.tickSpacing = 60 + int24(int256(poolIds.length)); // the pool the next visitor will get
            (target, data) = (address(manager), abi.encodeCall(manager.initialize, (key, uint160(1 << 96))));
        }
        if (which == 9) {
            (target, data) =
            (address(hook), abi.encodeCall(hook.beforeInitialize, (address(hook), key, uint160(1 << 96))));
        }
        if (which == 10) {
            (target, data) =
            (
                address(swapper),
                abi.encodeCall(swapper.unlockCallback, (abi.encode(key, false, uint128(1e6), actors[1])))
            );
        }
        if (which == 11) (target, data) = (address(tester), abi.encodeCall(tester.unlockCallback, (abi.encode(key))));
        if (which == 12) {
            key.hooks = OpenFeeHook(address(0));
            (target, data) =
            (address(swapper), abi.encodeCall(swapper.swapExactIn, (key, false, 1e6, 1, block.timestamp)));
        }
        if (which == 13) (target, data) = (address(hook), abi.encodeCall(hook.setFee, (keccak256("no such pool"), 1)));
        vm.prank(_actor(actorSeed));
        (bool ok,) = target.call(data);
        if (ok) broken = "an outsider's direct call went through";
        tampered++;
    }

    // --- helpers ---

    function poolCount() external view returns (uint256) {
        return poolIds.length;
    }

    function _changed(bytes32 poolId, uint24 fee) private {
        feeOf[poolId] = fee;
        changeOf[poolId]++;
        feesPaid += watchFee;
        onTheWay.push(Report(poolId, changeOf[poolId]));
    }

    /// @dev All liquidity belongs to the router, in one wide position per pool, so any actor may take it out.
    function _liquidity(address actor, bytes32 poolId, int256 delta) private {
        if (delta == 0) return;
        PoolKey memory key = hook.keyOf(poolId);
        int24 bound_ = 10 * key.tickSpacing;
        int24 mid = -202230 / key.tickSpacing * key.tickSpacing;
        vm.prank(actor);
        liquidityRouter.modifyLiquidity{value: delta > 0 ? 100_000 ether : 0}(
            key,
            ModifyLiquidityParams({
                tickLower: mid - 10 * bound_, tickUpper: mid + 10 * bound_, liquidityDelta: delta, salt: 0
            }),
            ""
        );
        liquidityOf[poolId] += delta;
    }

    function _statuses() private view returns (uint8[] memory statuses) {
        statuses = new uint8[](poolIds.length);
        for (uint256 i; i < statuses.length; i++) {
            statuses[i] = guard.statusOf(poolIds[i]);
        }
    }

    function _balances() private view returns (uint256[3] memory eth, uint256[3] memory usd) {
        for (uint256 i; i < actors.length; i++) {
            eth[i] = actors[i].balance;
            usd[i] = usdc.balanceOf(actors[i]);
        }
    }

    function _drop(uint256 seed) private {
        uint256 i = seed % onTheWay.length;
        onTheWay[i] = onTheWay[onTheWay.length - 1];
        onTheWay.pop();
    }

    function _actor(uint256 seed) private view returns (address) {
        return actors[seed % actors.length];
    }

    function _pool(uint256 seed) private view returns (bytes32) {
        return poolIds[seed % poolIds.length];
    }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 300
/// forge-config: default.invariant.fail-on-revert = true
contract PlatformInvariantTest is PlatformBase {
    using StateLibrary for IPoolManager;

    PlatformHandler handler;

    function setUp() public override {
        super.setUp();
        handler = new PlatformHandler(manager, hook, guard, tester, swapper, tank, usdc, modifyLiquidityNoChecks);
        targetContract(address(handler));
    }

    /// @notice Marks loosen only through a passed test; swaps go only through open, fully reported pools at a fee
    ///         within the limit; nobody touches another person's pool or money; direct calls are refused.
    function invariant_nothingForbiddenHappened() public view {
        assertEq(handler.broken(), "");
    }

    function invariant_guardedSwapHoldsNothing() public view {
        assertEq(address(swapper).balance, handler.strayEth());
        assertEq(usdc.balanceOf(address(swapper)), handler.strayUsdc());
        assertEq(manager.balanceOf(address(swapper), 0), 0);
        assertEq(manager.balanceOf(address(swapper), uint160(address(usdc))), 0);
    }

    function invariant_poolsBelongToTheirOwners() public view {
        uint256 count = handler.poolCount();
        assertEq(hook.poolCount(), count);
        for (uint256 i; i < count; i++) {
            bytes32 poolId = handler.poolIds(i);
            assertEq(hook.ownerOf(poolId), handler.ownerOf(poolId));
            assertEq(hook.feeOf(poolId), handler.feeOf(poolId));
            assertEq(hook.changeOf(poolId), handler.changeOf(poolId));
        }
    }

    function invariant_marksFollowTheReports() public view {
        uint256 count = handler.poolCount();
        for (uint256 i; i < count; i++) {
            bytes32 poolId = handler.poolIds(i);
            assertEq(guard.markOf(poolId).change, handler.reportedOf(poolId));
            assertEq(guard.markOf(poolId).lastChangeAt, handler.lastCallbackAt(poolId));
            if (handler.reportedOf(poolId) == 0) assertEq(guard.statusOf(poolId), 2);
            (bool open,,,) = swapper.isOpen(poolId);
            if (open) assertLe(handler.feeOf(poolId), MAX_FEE);
        }
    }

    /// @notice Every watch fee is in the tank, in PoolGuard's reserves or on its way to PoolReflex. Nowhere else.
    function invariant_watchFeesAreAllThere() public view {
        assertEq(handler.feesPaid(), address(tank).balance + proxy.reserves(address(guard)) + faucet.requested(reflex));
        assertEq(address(hook).balance, 0);
    }
}
