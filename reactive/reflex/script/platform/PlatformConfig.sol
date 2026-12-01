// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Hooks} from "v4-core/src/libraries/Hooks.sol";

import {ReflexConfig} from "../ReflexConfig.sol";

/// @notice Addresses and settings of the platform (OpenFeeHook, WatchTank, PoolGuardV2, PoolTester, GuardedSwap on
///         Base Sepolia; PoolReflexV2 on Lasna), shared by its scripts.
/// @dev The scripts send with the key in PRIVATE_KEY (scripts/with-key.mjs puts it there). Without PRIVATE_KEY they
///      send as forge's sender, which is how a rehearsal on anvil runs them: `--unlocked --sender <address>`.
///      Uniswap v4: https://docs.uniswap.org/contracts/v4/deployments (Base Sepolia).
abstract contract PlatformConfig is ReflexConfig {
    address internal constant POOL_MANAGER = 0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408;
    address internal constant POSITION_MANAGER = 0x4B2C77d209D3405F41a037Ec6c77F7F5b8e2ca80;
    address internal constant QUOTER = 0x5e6B8B8AFA7e5CEF6C09dd2A67aBA9FB12C75623;
    address internal constant USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    /// @notice Paid with every `openPool` and `setFee`. A change costs about 0.000133 ETH of lREACT on Lasna
    ///         (0.012937 lREACT measured, 100 per ETH); the reflex's 95% of this is 1.4x that.
    uint256 internal constant WATCH_FEE = 0.0002 ether;
    /// @notice The tank tops up when it holds this much: every 5 changes.
    uint256 internal constant REFILL_AT = 0.001 ether;
    /// @notice Gas limits the scripts set on `openPool` and `setFee`. WatchTank wants TOP_UP_GAS (420,000) left at every
    ///         deposit, more than either call uses, and forge script would set the limit from the gas used (x1.3).
    ///         The least that works is about 560,000 and 460,000 per transaction.
    uint256 public constant OPEN_GAS = 700_000;
    uint256 public constant SET_FEE_GAS = 600_000;
    /// @notice Most Base Sepolia ETH one faucet request may carry: the faucet's own cap (1 ETH, read from it).
    uint256 internal constant MAX_FAUCET_WEI = 1 ether;
    uint40 internal constant STABLE_SECONDS = 60;
    /// @notice 1%.
    uint24 internal constant MAX_FEE = 10_000;
    /// @notice 1 USDC.
    uint128 internal constant TRIAL_USDC = 1e6;
    /// @notice 2.5%: two fees of 1% and the highest protocol fee fit.
    uint256 internal constant MAX_LOSS_BPS = 250;
    /// @notice Reactive marks a change in about a second (median of 14, at most 2); this is two minutes.
    uint64 internal constant UNREPORTED_AFTER = 120;
    /// @notice The only hook flag: `beforeInitialize`, which turns away every pool not opened through the hook.
    uint160 internal constant HOOK_FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG);

    /// @dev Starts a broadcast and returns who sends. With EXPECT_SENDER set, anyone else stops the script before
    ///      it sends anything.
    function _start() internal returns (address sender) {
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) {
            vm.startBroadcast(pk);
            sender = vm.addr(pk);
        } else {
            vm.startBroadcast();
            (, sender,) = vm.readCallers();
        }
        _requireSender(sender, vm.envOr("EXPECT_SENDER", address(0)));
    }

    function _requireSender(address sender, address expected) internal pure {
        require(expected == address(0) || sender == expected, "the key is not EXPECT_SENDER's");
    }

    /// @dev Who `_start` will send as, without starting a broadcast.
    function _sender() internal returns (address sender) {
        sender = _start();
        vm.stopBroadcast();
    }

    /// @dev An address from the environment that must hold a contract, or zero if it is not set.
    function _existing(string memory name) internal view returns (address a) {
        a = vm.envOr(name, address(0));
        if (a != address(0)) require(a.code.length > 0, string.concat(name, " has no code on this chain"));
    }
}
