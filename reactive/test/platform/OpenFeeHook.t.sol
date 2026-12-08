// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";

import {PlatformBase} from "./PlatformBase.sol";
import {OpenFeeHook} from "../../src/platform/OpenFeeHook.sol";
import {IWatchTank} from "../../src/platform/WatchTank.sol";

/// @notice Calls the hook for someone else, as a router or a batching wallet would.
contract Relay {
    OpenFeeHook immutable hook;

    constructor(OpenFeeHook hook_) {
        hook = hook_;
    }

    function open(uint160 sqrtPriceX96, uint24 fee) external payable returns (bytes32 poolId) {
        (poolId,) = hook.openPool{value: msg.value}(sqrtPriceX96, fee);
    }

    function setFee(bytes32 poolId, uint24 fee) external payable {
        hook.setFee{value: msg.value}(poolId, fee);
    }
}

/// @notice A tank that calls back into the hook while the hook pays it.
contract ReentrantTank is IWatchTank {
    OpenFeeHook public hook;
    bytes32 public seenPool;
    uint64 public seenChange;
    bool public tried;
    bytes public result;

    function arm(OpenFeeHook hook_) external {
        hook = hook_;
    }

    function deposit() external payable {
        if (address(hook) == address(0) || tried) return;
        tried = true;
        OpenFeeHook.PoolView[] memory page = hook.pools(0, 1);
        seenPool = page[0].poolId;
        seenChange = page[0].change;
        (, result) = address(hook).call{value: msg.value}(abi.encodeCall(OpenFeeHook.setFee, (seenPool, 4_000)));
    }
}

contract OpenFeeHookTest is PlatformBase {
    using StateLibrary for IPoolManager;

    uint160 internal price;

    function setUp() public override {
        super.setUp();
        price = TickMath.getSqrtPriceAtTick(START_TICK);
    }

    // --- opening ---

    function test_permissions_onlyBeforeInitialize() public view {
        Hooks.Permissions memory p = hook.getHookPermissions();
        assertTrue(p.beforeInitialize);
        assertFalse(p.afterInitialize || p.beforeSwap || p.afterSwap || p.beforeAddLiquidity || p.afterAddLiquidity);
        assertFalse(p.beforeRemoveLiquidity || p.afterRemoveLiquidity || p.beforeDonate || p.afterDonate);
        assertFalse(p.beforeSwapReturnDelta || p.afterSwapReturnDelta);
        assertFalse(p.afterAddLiquidityReturnDelta || p.afterRemoveLiquidityReturnDelta);
    }

    function test_open_recordsTheCallerAndAnnouncesTheFirstFee() public {
        PoolKey memory expected = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(usdc)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        bytes32 expectedId = PoolId.unwrap(expected.toId());

        vm.expectEmit(address(hook));
        emit OpenFeeHook.PoolOpened(expectedId, alice, 60, price, FEE);
        vm.expectEmit(address(hook));
        emit OpenFeeHook.FeeUpdated(expectedId, 1, 0, FEE);
        vm.prank(alice);
        (bytes32 poolId, int24 spacing) = hook.openPool{value: WATCH_FEE}(price, FEE);

        assertEq(poolId, expectedId);
        assertEq(spacing, 60);
        assertEq(hook.ownerOf(poolId), alice);
        assertEq(hook.changeOf(poolId), 1);
        assertEq(hook.lastChangeAt(poolId), block.timestamp);
        assertEq(hook.feeOf(poolId), FEE);
        assertEq(abi.encode(hook.keyOf(poolId)), abi.encode(expected));
        (uint160 sqrtPrice,,, uint24 lpFee) = manager.getSlot0(PoolId.wrap(poolId));
        assertEq(sqrtPrice, price);
        assertEq(lpFee, FEE);
        assertEq(guard.statusOf(poolId), 2, "narrowed from the start");
        assertEq(address(hook).balance, 0);
        assertEq(address(tank).balance, WATCH_FEE);
    }

    function test_open_samePriceAndFee_givesSeparatePools() public {
        bytes32 first = openAs(alice, FEE);
        bytes32 second = openAs(bob, FEE);
        assertTrue(first != second);
        assertEq(hook.ownerOf(first), alice);
        assertEq(hook.ownerOf(second), bob);
        assertEq(hook.keyOf(first).tickSpacing, 60);
        assertEq(hook.keyOf(second).tickSpacing, 61);
    }

    function test_open_throughAContract_ownerIsTheContract() public {
        Relay relay = new Relay(hook);
        bytes32 poolId = relay.open{value: WATCH_FEE}(price, FEE);
        assertEq(hook.ownerOf(poolId), address(relay));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.NotPoolOwner.selector, poolId, alice));
        hook.setFee{value: WATCH_FEE}(poolId, 700);
    }

    /// @dev The way a pool's owner could be taken over: initialize the next pool's key directly, first.
    function test_initializeDirectly_reverts_soNobodyTakesAKeyOrAnOwner() public {
        PoolKey memory next = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(usdc)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        bytes memory refused = abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(hook),
            IHooks.beforeInitialize.selector,
            abi.encodeWithSelector(OpenFeeHook.OpenThroughHook.selector),
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
        vm.prank(bob);
        vm.expectRevert(refused);
        manager.initialize(next, price);

        // The key is still free for the next opener.
        assertEq(openAs(alice, FEE), PoolId.unwrap(next.toId()));
        assertEq(hook.ownerOf(PoolId.unwrap(next.toId())), alice);
    }

    function test_initializeDirectly_withOtherTokensOrFee_reverts() public {
        deployMintAndApprove2Currencies();
        vm.expectRevert();
        manager.initialize(PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, hook), SQRT_PRICE_1_1);
        vm.expectRevert();
        manager.initialize(PoolKey(currency0, currency1, 3000, 60, hook), SQRT_PRICE_1_1);
        assertEq(hook.poolCount(), 0);
    }

    function test_beforeInitialize_onlyThePoolManagerCalls() public {
        PoolKey memory k;
        vm.expectRevert(BaseHook.NotPoolManager.selector);
        hook.beforeInitialize(alice, k, price);
    }

    function test_open_rejectsZeroFee_badPrice_andTooHighFee() public {
        vm.startPrank(alice);
        vm.expectRevert(OpenFeeHook.ZeroFee.selector);
        hook.openPool{value: WATCH_FEE}(price, 0);
        vm.expectRevert(abi.encodeWithSelector(LPFeeLibrary.LPFeeTooLarge.selector, uint24(1_000_001)));
        hook.openPool{value: WATCH_FEE}(price, 1_000_001);
        vm.expectRevert(abi.encodeWithSelector(TickMath.InvalidSqrtPrice.selector, uint160(0)));
        hook.openPool{value: WATCH_FEE}(0, FEE);
        vm.stopPrank();
        assertEq(hook.poolCount(), 0, "nothing was kept");
    }

    function testFuzz_open_needsExactlyTheWatchFee(uint96 value) public {
        vm.assume(value != WATCH_FEE);
        vm.deal(alice, uint256(value));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.WrongWatchFee.selector, value, WATCH_FEE));
        hook.openPool{value: value}(price, FEE);
    }

    function test_open_whenEverySpacingIsTaken_reverts() public {
        // 32767 is the last spacing: as if 32767 - 60 pools were open.
        vm.store(address(hook), bytes32(_poolIdsSlot()), bytes32(uint256(32767 - 60)));
        assertEq(hook.poolCount(), 32767 - 60);
        vm.prank(alice);
        (, int24 spacing) = hook.openPool{value: WATCH_FEE}(price, FEE);
        assertEq(spacing, 32767, "the last one");
        vm.prank(alice);
        vm.expectRevert(OpenFeeHook.NoPoolsLeft.selector);
        hook.openPool{value: WATCH_FEE}(price, FEE);
    }

    function test_constructor_rejectsZeroAddresses() public {
        address target = address((uint160(0x9999) << 144) | HOOK_FLAGS);
        vm.expectRevert();
        deployCodeTo("OpenFeeHook.sol:OpenFeeHook", abi.encode(manager, address(0), tank, WATCH_FEE), target);
        vm.expectRevert();
        deployCodeTo("OpenFeeHook.sol:OpenFeeHook", abi.encode(manager, address(usdc), address(0), WATCH_FEE), target);
    }

    // --- changing the fee ---

    function test_setFee_countsChangesAndAnnouncesThem() public {
        bytes32 poolId = openAs(alice, FEE);
        skip(100);
        vm.expectEmit(address(hook));
        emit OpenFeeHook.FeeUpdated(poolId, 2, FEE, 100_000);
        setFeeAs(alice, poolId, 100_000);
        assertEq(hook.feeOf(poolId), 100_000);
        assertEq(hook.changeOf(poolId), 2);
        assertEq(hook.lastChangeAt(poolId), block.timestamp);

        // Putting it back is one more change, not an undo.
        vm.expectEmit(address(hook));
        emit OpenFeeHook.FeeUpdated(poolId, 3, 100_000, FEE);
        setFeeAs(alice, poolId, FEE);
        assertEq(hook.changeOf(poolId), 3);
    }

    function test_setFee_toZeroIsAllowed_andFromZeroBack() public {
        bytes32 poolId = openAs(alice, FEE);
        setFeeAs(alice, poolId, 0);
        assertEq(hook.feeOf(poolId), 0);
        setFeeAs(alice, poolId, 1);
        assertEq(hook.changeOf(poolId), 3);
    }

    function testFuzz_setFee_onlyThePoolsOwner(address caller, uint24 fee) public {
        vm.assume(caller != alice);
        bytes32 poolId = openAs(alice, FEE);
        openAs(bob, FEE); // owning another pool gives nothing here
        vm.deal(caller, WATCH_FEE);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.NotPoolOwner.selector, poolId, caller));
        hook.setFee{value: WATCH_FEE}(poolId, fee);
        assertEq(hook.feeOf(poolId), FEE);
        assertEq(hook.changeOf(poolId), 1);
    }

    function test_setFee_unknownPool_unchangedFee_tooHighFee_wrongValue() public {
        bytes32 poolId = openAs(alice, FEE);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.UnknownPool.selector, bytes32(uint256(1))));
        hook.setFee{value: WATCH_FEE}(bytes32(uint256(1)), 700);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.FeeUnchanged.selector, FEE));
        hook.setFee{value: WATCH_FEE}(poolId, FEE);
        vm.expectRevert(abi.encodeWithSelector(LPFeeLibrary.LPFeeTooLarge.selector, uint24(1_000_001)));
        hook.setFee{value: WATCH_FEE}(poolId, 1_000_001);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.WrongWatchFee.selector, WATCH_FEE - 1, WATCH_FEE));
        hook.setFee{value: WATCH_FEE - 1}(poolId, 700);
        vm.stopPrank();
        assertEq(hook.changeOf(poolId), 1, "a refused change is no change");
        assertEq(hook.feeOf(poolId), FEE);
    }

    /// @dev The fee cannot be changed around the hook: the PoolManager takes it from the hook only.
    function test_feeCannotBeChangedAroundTheHook() public {
        bytes32 poolId = openAs(alice, FEE);
        PoolKey memory k = hook.keyOf(poolId);
        vm.prank(alice);
        vm.expectRevert(IPoolManager.UnauthorizedDynamicLPFeeUpdate.selector);
        manager.updateDynamicLPFee(k, 900_000);
    }

    /// @dev Every FeeUpdated is one change number, in order, with no gap and no repeat.
    function testFuzz_changeNumbersFollowTheFees(uint24[8] memory fees) public {
        bytes32 poolId = openAs(alice, FEE);
        uint24 current = FEE;
        uint64 change = 1;
        for (uint256 i; i < fees.length; i++) {
            uint24 fee = uint24(bound(fees[i], 0, 1_000_000));
            if (fee == current) continue;
            change++;
            vm.expectEmit(address(hook));
            emit OpenFeeHook.FeeUpdated(poolId, change, current, fee);
            setFeeAs(alice, poolId, fee);
            current = fee;
        }
        assertEq(hook.changeOf(poolId), change);
        assertEq(hook.feeOf(poolId), current);
        assertEq(address(hook).balance, 0);
    }

    /// @dev The tank runs after the hook's own state is final, and the hook gives the tank no rights over pools.
    function test_reentryFromTheTank_changesNothing() public {
        ReentrantTank bad = new ReentrantTank();
        address target = address((uint160(0x7777) << 144) | HOOK_FLAGS);
        deployCodeTo("OpenFeeHook.sol:OpenFeeHook", abi.encode(manager, address(usdc), bad, WATCH_FEE), target);
        OpenFeeHook other = OpenFeeHook(target);
        bad.arm(other);
        vm.prank(alice);
        (bytes32 poolId,) = other.openPool{value: WATCH_FEE}(price, FEE);
        assertTrue(bad.tried());
        assertEq(bad.seenPool(), poolId, "the pool was already recorded");
        assertEq(bad.seenChange(), 1);
        assertEq(
            bad.result(), abi.encodeWithSelector(OpenFeeHook.NotPoolOwner.selector, poolId, address(bad)), "refused"
        );
        assertEq(other.changeOf(poolId), 1);
    }

    // --- listing ---

    function test_pools_pages() public {
        bytes32[] memory ids = new bytes32[](7);
        for (uint256 i; i < 7; i++) {
            ids[i] = openAs(i % 2 == 0 ? alice : bob, uint24(100 + i));
        }
        assertEq(hook.poolCount(), 7);
        OpenFeeHook.PoolView[] memory page = hook.pools(2, 3);
        assertEq(page.length, 3);
        for (uint256 i; i < 3; i++) {
            assertEq(page[i].poolId, ids[2 + i]);
            assertEq(page[i].owner, (2 + i) % 2 == 0 ? alice : bob);
            assertEq(page[i].fee, 102 + i);
            assertEq(page[i].change, 1);
            assertEq(page[i].openedAtBlock, block.number);
            assertEq(PoolId.unwrap(page[i].key.toId()), ids[2 + i]);
        }
        assertEq(hook.pools(5, 50).length, 2);
        assertEq(hook.pools(7, 50).length, 0);
        assertEq(hook.pools(type(uint256).max, type(uint256).max).length, 0);
        assertEq(hook.pools(0, 0).length, 0);
    }

    function test_pools_neverReturnsMoreThanMaxPage() public {
        for (uint256 i; i < 53; i++) {
            openAs(alice, FEE);
        }
        assertEq(hook.pools(0, type(uint256).max).length, 50);
        assertEq(hook.pools(50, type(uint256).max).length, 3);
    }

    function test_unknownPool_readsAsNothing() public {
        bytes32 nobody = keccak256("nobody");
        assertEq(hook.ownerOf(nobody), address(0));
        assertEq(hook.changeOf(nobody), 0);
        assertEq(hook.lastChangeAt(nobody), 0);
        assertEq(hook.feeOf(nobody), 0);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.UnknownPool.selector, nobody));
        hook.keyOf(nobody);
    }

    /// @dev Storage slot of the hook's pool list length: the first slot whose value follows `poolCount`.
    function _poolIdsSlot() internal returns (uint256) {
        uint256 snapshot = vm.snapshotState();
        for (uint256 slot; slot < 8; slot++) {
            vm.store(address(hook), bytes32(slot), bytes32(uint256(12345)));
            if (hook.poolCount() == 12345) {
                vm.revertToState(snapshot);
                return slot;
            }
            vm.revertToState(snapshot);
        }
        revert("slot not found");
    }
}
