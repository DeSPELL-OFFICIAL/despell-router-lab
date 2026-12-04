// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";

import {GuardedSwap} from "../../src/platform/GuardedSwap.sol";
import {OpenFeeHook} from "../../src/platform/OpenFeeHook.sol";
import {PoolMarks} from "../../src/platform/PoolMarks.sol";
import {PoolTester} from "../../src/platform/PoolTester.sol";
import {ICallbackProxy, ILreactFaucet, WatchTank} from "../../src/platform/WatchTank.sol";

/// @notice PoolGuardV2's marks without Reactive in front: `report` stands in for the callback.
contract TestGuard is PoolMarks {
    constructor(address owner_, uint40 stableSeconds_) PoolMarks(owner_, stableSeconds_) {}

    function report(bytes32 poolId, uint8 status, uint64 change) external {
        _report(poolId, status, "fee_changed", change, block.number, keccak256(abi.encode(poolId, change)));
    }
}

/// @notice Stands in for Reactive's callback proxy: reserves and debts, and a switch to refuse.
contract MockProxy is ICallbackProxy {
    mapping(address account => uint256) public reserves;
    mapping(address account => uint256) public debt;
    bool public refusing;
    uint256 public burn;
    WatchTank public reenter;

    function setRefusing(bool refusing_) external {
        refusing = refusing_;
    }

    /// @notice Makes `depositTo` use all the gas it is given.
    function setBurning(uint256 loops) external {
        burn = loops;
    }

    /// @notice Makes `depositTo` call back into the tank.
    function setReenter(WatchTank tank) external {
        reenter = tank;
    }

    function setDebt(address account, uint256 amount) external {
        debt[account] = amount;
    }

    function depositTo(address account) external payable {
        require(!refusing, "refused");
        for (uint256 i; i < burn; i++) {
            reserves[address(uint160(i + 1))] = i + 1;
        }
        if (address(reenter) != address(0)) {
            WatchTank tank = reenter;
            reenter = WatchTank(payable(0));
            tank.topUp();
        }
        reserves[account] += msg.value;
    }
}

contract MockFaucet is ILreactFaucet {
    mapping(address receiver => uint256) public requested;
    bool public refusing;
    uint256 public burn;
    uint256 public minGas;

    function setRefusing(bool refusing_) external {
        refusing = refusing_;
    }

    /// @notice Makes `request` use all the gas it is given.
    function setBurning(uint256 loops) external {
        burn = loops;
    }

    /// @notice Makes `request` refuse, cheaply, when it gets less than `gas_`.
    function setMinGas(uint256 gas_) external {
        minGas = gas_;
    }

    function request(address receiver) external payable {
        require(!refusing, "refused");
        require(gasleft() >= minGas, "low gas");
        for (uint256 i; i < burn; i++) {
            requested[address(uint160(i + 1))] = i + 1;
        }
        requested[receiver] += msg.value;
    }
}

/// @notice The whole platform on a fresh PoolManager, as it is deployed, with a 6-decimal USDC.
abstract contract PlatformBase is Deployers {
    using StateLibrary for IPoolManager;

    uint256 internal constant WATCH_FEE = 0.0002 ether;
    uint256 internal constant REFILL_AT = 0.001 ether;
    uint40 internal constant STABLE = 60;
    uint24 internal constant MAX_FEE = 10_000; // 1%
    uint128 internal constant TRIAL_USDC = 1e6;
    uint256 internal constant MAX_LOSS_BPS = 250;
    uint64 internal constant UNREPORTED_AFTER = 120;
    uint24 internal constant FEE = 500; // 0.05%
    /// @dev About 1650.83 USDC per ETH.
    int24 internal constant START_TICK = -202230;
    uint160 internal constant HOOK_FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG);

    MockERC20 internal usdc;
    MockProxy internal proxy;
    MockFaucet internal faucet;
    WatchTank internal tank;
    OpenFeeHook internal hook;
    TestGuard internal guard;
    PoolTester internal tester;
    GuardedSwap internal swapper;

    address internal operator = makeAddr("operator");
    address internal reflex = makeAddr("reflex");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public virtual {
        vm.warp(1_764_600_000);
        deployFreshManagerAndRouters();
        usdc = new MockERC20("USDC", "USDC", 6);
        proxy = new MockProxy();
        faucet = new MockFaucet();
        tank = new WatchTank(proxy, faucet, operator, REFILL_AT);
        hook = deployHook(address((uint160(0x8888) << 144) | HOOK_FLAGS));
        guard = new TestGuard(operator, STABLE);
        tester = new PoolTester(manager, hook, guard, MAX_FEE, TRIAL_USDC, MAX_LOSS_BPS, UNREPORTED_AFTER);
        swapper = new GuardedSwap(manager, hook, guard);
        vm.startPrank(operator);
        guard.setTester(address(tester));
        tank.setTargets(address(guard), reflex);
        vm.stopPrank();
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        usdc.mint(alice, 1_000_000e6);
        usdc.mint(bob, 1_000_000e6);
    }

    function deployHook(address target) internal returns (OpenFeeHook) {
        deployCodeTo("OpenFeeHook.sol:OpenFeeHook", abi.encode(manager, address(usdc), tank, WATCH_FEE), target);
        return OpenFeeHook(target);
    }

    function openAs(address who, uint24 fee) internal returns (bytes32 poolId) {
        vm.prank(who);
        (poolId,) = hook.openPool{value: WATCH_FEE}(TickMath.getSqrtPriceAtTick(START_TICK), fee);
    }

    function setFeeAs(address who, bytes32 poolId, uint24 fee) internal {
        vm.prank(who);
        hook.setFee{value: WATCH_FEE}(poolId, fee);
    }

    /// @notice What Reactive does about a second after a change.
    function deliver(bytes32 poolId) internal {
        guard.report(poolId, 2, hook.changeOf(poolId));
    }

    /// @notice Liquidity above the price: ETH only.
    function addEthOnly(address who, bytes32 poolId, uint256 ethAmount) internal {
        PoolKey memory k = hook.keyOf(poolId);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        int24 lower = floorTick(tick, k.tickSpacing) + k.tickSpacing;
        int24 upper = lower + 10 * k.tickSpacing;
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmount0(
            TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), ethAmount
        );
        modify(who, k, lower, upper, int256(uint256(liquidity)));
    }

    /// @notice Liquidity on both sides of the price.
    function addBothSides(address who, bytes32 poolId, uint128 liquidity) internal {
        PoolKey memory k = hook.keyOf(poolId);
        (, int24 tick,,) = manager.getSlot0(PoolId.wrap(poolId));
        int24 mid = floorTick(tick, k.tickSpacing);
        modify(who, k, mid - 100 * k.tickSpacing, mid + 100 * k.tickSpacing, int256(uint256(liquidity)));
    }

    function modify(address who, PoolKey memory k, int24 lower, int24 upper, int256 delta) internal {
        vm.startPrank(who);
        usdc.approve(address(modifyLiquidityRouter), type(uint256).max);
        uint256 value = delta > 0 ? 50 ether : 0;
        modifyLiquidityRouter.modifyLiquidity{value: value}(
            k, ModifyLiquidityParams({tickLower: lower, tickUpper: upper, liquidityDelta: delta, salt: 0}), ""
        );
        vm.stopPrank();
    }

    /// @notice A pool that is open: seeded on both sides, reported, still, tested.
    function openedPool(address who, uint24 fee) internal returns (bytes32 poolId) {
        poolId = openAs(who, fee);
        addBothSides(who, poolId, 1e15);
        deliver(poolId);
        skip(STABLE);
        tester.reopen(poolId);
    }

    function floorTick(int24 tick, int24 spacing) internal pure returns (int24 floor) {
        floor = tick / spacing * spacing;
        if (floor > tick) floor -= spacing;
    }

    function keyOf(bytes32 poolId) internal view returns (PoolKey memory) {
        return hook.keyOf(poolId);
    }
}
