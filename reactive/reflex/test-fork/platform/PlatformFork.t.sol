// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, Vm} from "forge-std/Test.sol";
import {IReactive} from "@reactive/src/interfaces/IReactive.sol";
import {ISystemContract} from "@reactive/src/interfaces/ISystemContract.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {IPositionManager} from "v4-periphery/src/interfaces/IPositionManager.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {GuardedSwap} from "@platform/GuardedSwap.sol";
import {OpenFeeHook} from "@platform/OpenFeeHook.sol";
import {PoolTester} from "@platform/PoolTester.sol";
import {ICallbackProxy, WatchTank} from "@platform/WatchTank.sol";
import {PoolGuardV2} from "../../src/platform/PoolGuardV2.sol";
import {PoolReflexV2} from "../../src/platform/PoolReflexV2.sol";
import {BuyLreact} from "../../script/platform/BuyLreact.s.sol";
import {DeployGuardAndTester} from "../../script/platform/DeployGuardAndTester.s.sol";
import {FundGuard} from "../../script/platform/FundGuard.s.sol";
import {DeployTankAndHook} from "../../script/platform/DeployTankAndHook.s.sol";
import {PlatformConfig} from "../../script/platform/PlatformConfig.sol";
import {Visit} from "../../script/platform/Visit.s.sol";
import {MockSystem} from "../../test/mocks/ReactiveMocks.sol";

/// @notice Shows the scripts' check that the key is the expected one.
contract ConfigHarness is PlatformConfig {
    function requireSender(address sender, address expected) external pure {
        _requireSender(sender, expected);
    }
}

/// @notice The whole platform on a fork of Base Sepolia, deployed and used by the same scripts the person runs, against
///         Uniswap's real PoolManager, PositionManager and V4Quoter, and Reactive's real callback proxy and faucet.
///         PoolReflexV2 runs here too, with a stand-in system contract; its callbacks are delivered as the real proxy
///         delivers them, with the first argument overwritten by PoolReflexV2's address.
contract PlatformForkTest is Test {
    using StateLibrary for IPoolManager;

    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address constant CALLBACK_PROXY = 0x476F44b11F5C942c58f4c8E3d0300E5710743585;
    address constant FAUCET = 0x2afaFD298b23b62760711756088F75B7409f5967;
    address constant POOL_MANAGER = 0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408;
    address constant POSITION_MANAGER = 0x4B2C77d209D3405F41a037Ec6c77F7F5b8e2ca80;
    address constant USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    uint256 constant KEY = 0xA11CE;
    uint256 constant WATCH_FEE = 0.0002 ether;

    address visitor;
    address stranger = makeAddr("stranger");
    MockSystem system;
    WatchTank tank;
    OpenFeeHook hook;
    PoolReflexV2 reflex;
    PoolGuardV2 guard;
    PoolTester tester;
    GuardedSwap swapper;
    Visit visit;

    function setUp() public {
        vm.createSelectFork("base_sepolia");
        visitor = vm.addr(KEY);
        vm.deal(visitor, 1 ether);
        deal(USDC, visitor, 10e6);
        // The same value in every test: vm.setEnv is shared by tests running in parallel.
        vm.setEnv("PRIVATE_KEY", vm.toString(bytes32(KEY)));
        vm.etch(SYSTEM, address(new MockSystem()).code);
        system = MockSystem(payable(SYSTEM));

        (tank, hook) = new DeployTankAndHook().deploy(address(0));
        vm.prank(visitor);
        reflex = new PoolReflexV2(block.chainid, address(hook), block.chainid, visitor);
        DeployGuardAndTester.Deployed memory d;
        d = new DeployGuardAndTester().deploy(tank, address(hook), address(reflex), 0.0002 ether, d);
        (guard, tester, swapper) = (d.guard, d.tester, d.swapper);
        vm.prank(visitor);
        reflex.setGuard(address(guard));
        visit = new Visit();
    }

    // --- Reactive, as it runs ---

    /// @dev Hands every FeeUpdated recorded since the last call to PoolReflexV2, as Reactive Network would.
    function _react() internal returns (uint256 reacted) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(hook)) continue;
            IReactive.LogRecord memory r;
            r.chainId = block.chainid;
            r.contractAddress = logs[i].emitter;
            r.topic0 = uint256(logs[i].topics[0]);
            if (r.topic0 != reflex.FEE_UPDATED_TOPIC0()) continue;
            r.topic1 = uint256(logs[i].topics[1]);
            r.topic2 = uint256(logs[i].topics[2]);
            r.data = logs[i].data;
            r.blockNumber = block.number;
            r.txHash = uint256(keccak256(abi.encode(i, block.number)));
            vm.prank(SYSTEM);
            reflex.react(r);
            reacted++;
        }
    }

    /// @dev Delivers the newest callback request through the real proxy's address.
    function _deliver() internal {
        ISystemContract.CallbackConfiguration_V_1_0 memory c = system.request(system.requestCount() - 1);
        assertEq(c.recipient, address(guard));
        bytes memory payload = c.payload;
        address requester = address(reflex);
        assembly {
            mstore(add(payload, 36), requester)
        }
        vm.prank(CALLBACK_PROXY);
        (bool ok,) = address(guard).call{gas: c.gasLimit - 130_000}(payload);
        assertTrue(ok, "callback");
    }

    function _change(bytes32 poolId, uint24 fee) internal {
        vm.recordLogs();
        visit.setFee(hook, poolId, fee);
        assertEq(_react(), 1);
        _deliver();
    }

    function _expectBlocked(bytes32 poolId, uint8 status) internal {
        PoolKey memory key = hook.keyOf(poolId);
        vm.prank(stranger);
        vm.deal(stranger, 1 ether);
        vm.expectRevert(abi.encodeWithSelector(GuardedSwap.PoolNotOpen.selector, poolId, status));
        swapper.swapExactIn{value: 1e14}(key, true, 1e14, 1, block.timestamp);
    }

    // --- the deployment ---

    function test_deployment_isWiredOnce() public {
        assertEq(uint160(address(hook)) & Hooks.ALL_HOOK_MASK, Hooks.BEFORE_INITIALIZE_FLAG);
        assertEq(hook.usdc(), USDC);
        assertEq(address(hook.tank()), address(tank));
        assertEq(tank.guard(), address(guard));
        assertEq(tank.reflex(), address(reflex));
        assertEq(guard.tester(), address(tester));
        assertEq(guard._CALLBACK_SENDER(), address(reflex));
        assertEq(address(guard).balance, 0.0002 ether);
        assertEq(reflex.FEE_UPDATED_TOPIC0(), uint256(OpenFeeHook.FeeUpdated.selector));
        (, address a, uint256 t0,,,) = system.subscriptions(0);
        assertEq(a, address(hook));
        assertEq(t0, uint256(OpenFeeHook.FeeUpdated.selector));

        // Running the scripts again changes nothing.
        (WatchTank tank2, OpenFeeHook hook2) = new DeployTankAndHook().deploy(address(tank));
        assertEq(address(tank2), address(tank));
        assertEq(address(hook2), address(hook));
        DeployGuardAndTester.Deployed memory d = DeployGuardAndTester.Deployed(guard, tester, swapper);
        d = new DeployGuardAndTester().deploy(tank, address(hook), address(reflex), 1, d);
        assertEq(address(d.guard), address(guard));
        assertEq(tank.guard(), address(guard));
    }

    // --- a visitor, from opening to reopening ---

    function test_visitor_opensChangesAndReopens() public {
        // Open with ETH-only liquidity: two transactions.
        vm.recordLogs();
        (bytes32 poolId, uint256 tokenId) = visit.open(hook, 500, 0.001 ether);
        assertEq(hook.ownerOf(poolId), visitor);
        assertEq(IERC721(POSITION_MANAGER).ownerOf(tokenId), visitor);
        assertEq(guard.statusOf(poolId), 2, "narrowed from the start");
        _expectBlocked(poolId, 2);

        // About a second later Reactive reports the opening; the test passes once the pool has been still.
        assertEq(_react(), 1);
        _deliver();
        assertEq(guard.markOf(poolId).change, 1);
        PoolTester.Report memory r = tester.preview(poolId);
        assertEq(uint256(r.outcome), uint256(PoolTester.Outcome.NotStable));
        vm.warp(r.retryAt);
        visit.reopen(tester, poolId);
        assertEq(guard.statusOf(poolId), 0);

        // A trade through GuardedSwap gets the quote, with an allowance of exactly the amount.
        uint256 ethBefore = visitor.balance;
        uint256 out = visit.swap(swapper, poolId, false, 0.5e6);
        assertApproxEqRel(out, 0.0003 ether, 0.02e18);
        assertEq(visitor.balance, ethBefore + out);
        assertEq(IERC20(USDC).balanceOf(visitor), 10e6 - 0.5e6);
        assertEq(IERC20(USDC).allowance(visitor, address(swapper)), 0);
        assertEq(address(swapper).balance, 0);
        assertEq(IERC20(USDC).balanceOf(address(swapper)), 0);

        // 0.05% -> 10%: narrowed, trades refused, and the test refuses the fee.
        _change(poolId, 100_000);
        assertEq(guard.statusOf(poolId), 2);
        _expectBlocked(poolId, 2);
        skip(60);
        assertEq(uint256(tester.preview(poolId).outcome), uint256(PoolTester.Outcome.FeeTooHigh));

        // Back to 0.05%: still narrowed until the test passes again.
        _change(poolId, 500);
        assertEq(guard.statusOf(poolId), 2, "putting the fee back does not reopen");
        _expectBlocked(poolId, 2);
        skip(60);
        visit.reopen(tester, poolId);
        assertEq(guard.statusOf(poolId), 0);

        // Five watch fees: the tank topped up PoolGuard's reserves and asked the faucet for PoolReflex's lREACT.
        assertEq(hook.changeOf(poolId), 3);
        _change(poolId, 3000);
        _change(poolId, 500);
        assertEq(address(tank).balance, 0, "the real proxy and faucet took their shares");
        assertEq(ICallbackProxy(CALLBACK_PROXY).reserves(address(guard)), 5 * WATCH_FEE * 500 / 10_000);
    }

    function test_visitor_takesTheirLiquidityOut() public {
        vm.recordLogs();
        (bytes32 poolId, uint256 tokenId) = visit.open(hook, 500, 0.001 ether);
        _react();
        _deliver();
        skip(60);
        visit.reopen(tester, poolId);

        uint256 before = visitor.balance;
        visit.removeLiquidity(tokenId);
        assertApproxEqAbs(visitor.balance, before + 0.001 ether, 1e4, "the ETH came back, less rounding");

        // An empty pool cannot pass its test again.
        _change(poolId, 3000);
        skip(60);
        assertEq(uint256(tester.preview(poolId).outcome), uint256(PoolTester.Outcome.NoLiquidity));
        // And GuardedSwap refuses to trade into nothing.
        _expectBlocked(poolId, 2);
    }

    /// @dev Nobody but the opener changes the pool, and nobody opens the next pool's key first.
    // --- lREACT for Lasna ---

    /// @dev The person's script buys lREACT through Reactive's faucet when the wallet is short: the visitor pays, and
    ///      an amount above the faucet's cap is refused before anything is sent.
    function test_buyLreact_paysTheFaucet_withinItsCap() public {
        BuyLreact buyer = new BuyLreact();
        uint256 balance = visitor.balance;
        buyer.buy(0.0011 ether);
        assertEq(balance - visitor.balance, 0.0011 ether);

        vm.expectRevert("amount out of range: above the faucet's cap is lost");
        buyer.buy(1 ether + 1);
        vm.expectRevert("amount out of range: above the faucet's cap is lost");
        buyer.buy(0);
    }

    /// @dev Every platform script stops before sending if the key is not the one the person's script expects.
    function test_expectSender_refusesAnotherKey() public {
        ConfigHarness harness = new ConfigHarness();
        harness.requireSender(visitor, address(0));
        harness.requireSender(visitor, visitor);
        vm.expectRevert("the key is not EXPECT_SENDER's");
        harness.requireSender(stranger, visitor);
    }

    /// @dev The operator tops up PoolGuardV2's callback reserves through the real proxy; a debt is paid first, and an
    ///      amount out of range or a guard with no code stops before anything is sent.
    function test_fundGuard_addsToTheGuardsReserves() public {
        ICallbackProxy proxy = ICallbackProxy(CALLBACK_PROXY);
        FundGuard funder = new FundGuard();
        uint256 reserves = proxy.reserves(address(guard));
        uint256 balance = visitor.balance;
        funder.fund(address(guard), 0.001 ether);
        assertEq(proxy.reserves(address(guard)), reserves + 0.001 ether);
        assertEq(proxy.debt(address(guard)), 0);
        assertEq(balance - visitor.balance, 0.001 ether);

        vm.expectRevert("amount out of range");
        funder.fund(address(guard), 0.01 ether + 1);
        vm.expectRevert("amount out of range");
        funder.fund(address(guard), 0);
        vm.expectRevert("guard has no code on this chain");
        funder.fund(stranger, 0.001 ether);
    }

    // --- gas limits ---

    /// @dev A transaction starts with every slot cold.
    function _cool() internal {
        vm.cool(address(hook));
        vm.cool(address(tank));
        vm.cool(POOL_MANAGER);
    }

    /// @dev Gas a call uses as a transaction's only call, measured and undone.
    function _used(bytes memory data) internal returns (uint256 used) {
        uint256 snap = vm.snapshotState();
        _cool();
        vm.prank(visitor);
        uint256 before = gasleft();
        (bool ok,) = address(hook).call{value: WATCH_FEE}(data);
        used = before - gasleft();
        assertTrue(ok);
        vm.revertToState(snap);
    }

    /// @dev Calls the hook as a transaction with gas limit `txGas` would: less 21,000 for the transaction and a little
    ///      for its calldata.
    function _callAsTx(bytes memory data, uint256 txGas) internal returns (bool ok, bytes memory ret) {
        _cool();
        vm.prank(visitor);
        (ok, ret) = address(hook).call{value: WATCH_FEE, gas: txGas - 25_000}(data);
    }

    /// @dev forge script sets a transaction's gas limit from the gas its simulation used, times 1.3. WatchTank wants
    ///      TOP_UP_GAS left at every deposit, more than openPool or setFee uses, so with forge's limit both revert
    ///      NeedMoreGas, and the visit would stop at its first step. Visit sets fixed limits; they pass, also when the
    ///      deposit tops up through Reactive's real proxy and faucet.
    function test_gasLimits_forgesWouldRevert_visitsPass() public {
        uint160 price = TickMath.getSqrtPriceAtTick(-202230);
        bytes memory openCall = abi.encodeCall(OpenFeeHook.openPool, (price, 500));
        uint256 openUsed = _used(openCall);
        (bool ok, bytes memory ret) = _callAsTx(openCall, (openUsed + 25_000) * 13 / 10);
        assertFalse(ok, "forge's openPool limit");
        assertEq(bytes4(ret), WatchTank.NeedMoreGas.selector);
        assertEq(hook.poolCount(), 0);

        (ok,) = _callAsTx(openCall, visit.OPEN_GAS());
        assertTrue(ok, "Visit's openPool limit");
        bytes32 poolId = hook.pools(0, 1)[0].poolId;

        bytes memory feeCall = abi.encodeCall(OpenFeeHook.setFee, (poolId, 3000));
        uint256 feeUsed = _used(feeCall);
        (ok, ret) = _callAsTx(feeCall, (feeUsed + 25_000) * 13 / 10);
        assertFalse(ok, "forge's setFee limit");
        assertEq(bytes4(ret), WatchTank.NeedMoreGas.selector);

        // Changes 2 to 4 fill the tank to four fees; change 5 tops up through the real proxy and faucet.
        for (uint24 fee = 600; fee < 900; fee += 100) {
            (ok,) = _callAsTx(abi.encodeCall(OpenFeeHook.setFee, (poolId, fee)), visit.SET_FEE_GAS());
            assertTrue(ok, "Visit's setFee limit");
        }
        assertEq(address(tank).balance, 4 * WATCH_FEE);
        uint256 reserves = ICallbackProxy(CALLBACK_PROXY).reserves(address(guard));
        (ok,) = _callAsTx(feeCall, visit.SET_FEE_GAS());
        assertTrue(ok, "Visit's setFee limit, with the top-up");
        assertEq(address(tank).balance, 0);
        assertEq(ICallbackProxy(CALLBACK_PROXY).reserves(address(guard)), reserves + 5 * WATCH_FEE * 500 / 10_000);
        assertEq(hook.changeOf(poolId), 5);
        emit log_named_uint("openPool gas used", openUsed);
        emit log_named_uint("setFee gas used", feeUsed);
    }

    /// @dev The limits above are the ones Visit puts on its two calls.
    function test_visit_setsTheGasLimits() public {
        uint64 openGas = uint64(visit.OPEN_GAS());
        uint64 setFeeGas = uint64(visit.SET_FEE_GAS());
        vm.expectCall(address(hook), WATCH_FEE, openGas, abi.encodePacked(OpenFeeHook.openPool.selector));
        (bytes32 poolId,) = visit.open(hook, 500, 0.001 ether);
        vm.expectCall(address(hook), WATCH_FEE, setFeeGas, abi.encodeCall(OpenFeeHook.setFee, (poolId, 3000)));
        visit.setFee(hook, poolId, 3000);
    }

    function test_strangers_cannotTakeOverPools() public {
        (bytes32 poolId,) = visit.open(hook, 500, 0.001 ether);
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OpenFeeHook.NotPoolOwner.selector, poolId, stranger));
        hook.setFee{value: WATCH_FEE}(poolId, 100_000);

        PoolKey memory next = hook.keyOf(poolId);
        next.tickSpacing += 1;
        vm.prank(stranger);
        vm.expectRevert();
        IPoolManager(POOL_MANAGER).initialize(next, TickMath.getSqrtPriceAtTick(0));

        vm.prank(stranger);
        (bytes32 theirs,) = hook.openPool{value: WATCH_FEE}(TickMath.getSqrtPriceAtTick(-202230), 3000);
        assertEq(hook.ownerOf(theirs), stranger);
        assertEq(hook.keyOf(theirs).tickSpacing, next.tickSpacing);
    }
}
