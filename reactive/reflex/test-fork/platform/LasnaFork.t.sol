// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test, stdStorage, StdStorage} from "forge-std/Test.sol";

import {IPayable} from "@reactive/src/interfaces/IPayable.sol";

import {PoolReflexV2} from "../../src/platform/PoolReflexV2.sol";

/// @notice PoolReflexV2 on a fork of Reactive Lasna, against the real system contract.
contract LasnaForkTest is Test {
    using stdStorage for StdStorage;

    address payable constant SYSTEM = payable(0x8888888888888888888888888888888888888888);
    /// @dev A real faucet delivery (0.8 lREACT), recorded in deployments/reflex.json, and the account it paid.
    ///      Transaction 0xfe799e41f1eb16be87939ca2bb7f05135140b77dc255fc9fa3efa21e59896737.
    bytes constant DELIVERY_INPUT = hex"cebbda8d000000000000000000000000a006550a38e355060e84b2a66aca2b90732f9e4d000000000000000000000000"
        hex"000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000"
        hex"00014a340000000000000000000000002afafd298b23b62760711756088f75b7409f59678e191feb68ec1876759612d0"
        hex"37a111be48d8ec3db7f72e4e7d321c2c8008bd0d000000000000000000000000aa1ad3e8d3529356ac58e28fed9080ff"
        hex"530f07ee000000000000000000000000000000000000000000000000001c6bf526340000000000000000000000000000"
        hex"000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
        hex"000001800000000000000000000000000000000000000000000000000000000003c9b079000000000000000000000000"
        hex"00000000000000000000000000000000000000038be42db7d381c18fe5c4cf97e6a979279c4062c57fef6f46453285f8"
        hex"3a259d90cc9a60819dd42e8777959ae5c2733c1d66751208efe40a525d1a9cd90a4a2abe000000000000000000000000"
        hex"000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000"
        hex"00000000";
    uint256 constant DELIVERY_BLOCK = 9237417;
    address constant DELIVERY_SENDER = 0x038E06667e42782E571EaB20432b9237F9bD6B82;
    address payable constant DELIVERY_RECEIVER = payable(0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee);

    address operator = makeAddr("operator");
    address hook = makeAddr("hook");

    function _owe(address reflex, uint256 amount) internal {
        stdstore.target(SYSTEM).sig("debt(address)").with_key(reflex).checked_write(amount);
        assertEq(_debt(reflex), amount);
    }

    function _debt(address account) internal view returns (uint256) {
        return IPayable(SYSTEM).debt(account);
    }

    function _send(address to, uint256 amount, uint256 gasLimit) internal returns (bool ok) {
        vm.deal(address(this), amount);
        (ok,) = to.call{value: amount, gas: gasLimit}("");
    }

    function test_subscribes_andArrivingLreactPaysTheDebt() public {
        vm.createSelectFork("lasna");
        PoolReflexV2 reflex = new PoolReflexV2(84532, hook, 84532, operator);

        // No debt: the money stays.
        assertTrue(_send(address(reflex), 0.019 ether, 1_000_000));
        assertEq(address(reflex).balance, 0.019 ether);

        _owe(address(reflex), 0.03 ether);
        // Not enough yet: all of it goes towards the debt.
        assertTrue(_send(address(reflex), 0.001 ether, 1_000_000));
        assertEq(_debt(address(reflex)), 0.01 ether);
        assertEq(address(reflex).balance, 0);
        // The rest, and Reactive serves the contract again.
        vm.expectEmit(SYSTEM);
        emit WhitelistContract(address(reflex));
        assertTrue(_send(address(reflex), 0.019 ether, 1_000_000));
        assertEq(_debt(address(reflex)), 0);
        assertEq(address(reflex).balance, 0.009 ether);
    }

    function test_aTransferWithLittleGas_stillArrives() public {
        vm.createSelectFork("lasna");
        PoolReflexV2 reflex = new PoolReflexV2(84532, hook, 84532, operator);
        _owe(address(reflex), 0.03 ether);
        assertTrue(_send(address(reflex), 0.05 ether, 2_300));
        assertEq(address(reflex).balance, 0.05 ether);
        assertEq(_debt(address(reflex)), 0.03 ether);
        reflex.coverDebt();
        assertEq(_debt(address(reflex)), 0);
        assertEq(address(reflex).balance, 0.02 ether);
    }

    /// @dev The faucet's real delivery, replayed with a PoolReflexV2 in debt as the receiver.
    function test_aRealFaucetDelivery_paysTheDebt() public {
        vm.createSelectFork("lasna", DELIVERY_BLOCK - 1);
        uint256 before = DELIVERY_RECEIVER.balance;
        deployCodeTo(
            "PoolReflexV2.sol:PoolReflexV2",
            abi.encode(uint256(84532), hook, uint256(84532), operator),
            DELIVERY_RECEIVER
        );
        _owe(DELIVERY_RECEIVER, 0.05 ether);
        vm.prank(DELIVERY_SENDER, DELIVERY_SENDER);
        (bool ok,) = SYSTEM.call{gas: 900_000}(DELIVERY_INPUT);
        assertTrue(ok);
        assertEq(_debt(DELIVERY_RECEIVER), 0);
        assertEq(DELIVERY_RECEIVER.balance, before + 0.8 ether - 0.05 ether);
    }

    event WhitelistContract(address indexed contract_);
}
