// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IV3ExactInputSingle, RoundTripProbe} from "../src/RoundTripProbe.sol";

/// A small ERC-20 with the knobs a trap token turns: a transfer tax, a blocked sender, and an `approve` that answers
/// false or nothing.
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public taxBps;
    address public blockedSender;
    uint8 public approveAnswer; // 0 true, 1 false, 2 nothing

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setTax(uint256 bps) external {
        taxBps = bps;
    }

    function blockSender(address account) external {
        blockedSender = account;
    }

    function setApproveAnswer(uint8 answer) external {
        approveAnswer = answer;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
        if (approveAnswer == 2) assembly { return(0, 0) }
        bool ok = approveAnswer == 0;
        assembly {
            mstore(0, ok)
            return(0, 32)
        }
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        move(from, to, amount);
        return true;
    }

    function move(address from, address to, uint256 amount) internal {
        require(from != blockedSender, "blocked");
        balanceOf[from] -= amount;
        uint256 tax = amount * taxBps / 10_000;
        balanceOf[to] += amount - tax;
    }
}

/// A router with one fixed price: 1 wrapped coin = PRICE tokens, less the pool fee on each leg.
contract MockRouter is IV3ExactInputSingle {
    uint256 internal constant PRICE = 1000;
    MockToken public immutable wrapped;
    MockToken public immutable token;
    bool public buyReverts;

    constructor(MockToken wrapped_, MockToken token_) {
        wrapped = wrapped_;
        token = token_;
    }

    function setBuyReverts(bool reverts) external {
        buyReverts = reverts;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        if (p.tokenIn == address(wrapped)) {
            require(!buyReverts, "buy");
            require(msg.value == p.amountIn, "value");
            out = p.amountIn * PRICE * (1e6 - p.fee) / 1e6;
            token.transfer(p.recipient, out);
        } else {
            token.transferFrom(msg.sender, address(this), p.amountIn);
            out = p.amountIn * (1e6 - p.fee) / 1e6 / PRICE;
            wrapped.mint(p.recipient, out);
        }
        require(out >= p.amountOutMinimum, "min");
    }
}

contract RoundTripProbeTest is Test {
    uint24 internal constant FEE = 500;
    uint256 internal constant AMOUNT = 1 ether;

    MockToken internal wrapped;
    MockToken internal token;
    MockRouter internal router;
    RoundTripProbe internal probe;

    function setUp() public {
        wrapped = new MockToken();
        token = new MockToken();
        router = new MockRouter(wrapped, token);
        token.mint(address(router), 1e30);
        probe = new RoundTripProbe();
        vm.deal(address(probe), 2 ether);
    }

    function run_() internal returns (uint8 status, uint256 bought, uint256 soldBack) {
        return probe.roundTrip(address(router), address(wrapped), address(token), FEE, AMOUNT);
    }

    function test_aCleanRoundTripLosesOnlyThePoolFee() public {
        (uint8 status, uint256 bought, uint256 soldBack) = run_();
        assertEq(status, probe.OK());
        assertEq(bought, AMOUNT * 1000 * 999_500 / 1e6);
        assertEq(soldBack, bought * 999_500 / 1e6 / 1000);
        // 1 − (1 − 0.0005)² ≈ 9.9975bp
        assertEq((AMOUNT - soldBack) * 10_000 / AMOUNT, 9);
    }

    function test_aTransferTaxIsCountedFromTheBalance() public {
        token.setTax(1000); // 10% on every transfer: the buy leg and the sell leg
        (uint8 status, uint256 bought, uint256 soldBack) = run_();
        assertEq(status, probe.OK());
        assertEq(bought, AMOUNT * 1000 * 999_500 / 1e6 * 9000 / 10_000);
        // The router charges the full amount it pulls, the tax lands on its side, so the sell still pays for `bought`.
        assertLt(soldBack, AMOUNT * 9000 / 10_000);
    }

    function test_aBlockedSellIsSellReverted() public {
        token.blockSender(address(probe));
        (uint8 status, uint256 bought, uint256 soldBack) = run_();
        assertEq(status, probe.SELL_REVERTED());
        assertGt(bought, 0);
        assertEq(soldBack, 0);
    }

    function test_aRevertedBuyMeasuresNothing() public {
        router.setBuyReverts(true);
        (uint8 status, uint256 bought, uint256 soldBack) = run_();
        assertEq(status, probe.BUY_REVERTED());
        assertEq(bought, 0);
        assertEq(soldBack, 0);
    }

    function test_aBuyThatDeliversNothingLosesTheWholeAmount() public {
        token.setTax(10_000);
        (uint8 status, uint256 bought,) = run_();
        assertEq(status, probe.NOTHING_ARRIVED());
        assertEq(bought, 0);
    }

    function test_anApproveThatAnswersFalseStopsTheSell() public {
        token.setApproveAnswer(1);
        (uint8 status, uint256 bought,) = run_();
        assertEq(status, probe.APPROVE_FAILED());
        assertGt(bought, 0);
    }

    function test_anApproveThatAnswersNothingIsFine() public {
        token.setApproveAnswer(2);
        (uint8 status,,) = run_();
        assertEq(status, probe.OK());
    }

    /// The probe is only ever placed with state overrides; its runtime code must equal the copy the TypeScript patrol
    /// sends (`xlayer/src/patrol/probe-code.ts`, written by `node scripts/build-probe.ts` with this exact text).
    function test_theCommittedRuntimeCodeIsThisContract() public view {
        string memory committed = vm.readFile(string.concat(vm.projectRoot(), "/../src/patrol/probe-code.ts"));
        string memory expected = string.concat(
            "// Generated by xlayer/scripts/build-probe.ts from contracts/src/RoundTripProbe.sol; forge test checks it.\n",
            'export const ROUND_TRIP_PROBE_RUNTIME = "',
            vm.toString(type(RoundTripProbe).runtimeCode),
            '";\n'
        );
        assertEq(committed, expected);
    }
}
