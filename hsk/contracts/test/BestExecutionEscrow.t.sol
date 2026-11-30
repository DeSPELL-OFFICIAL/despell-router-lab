// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BestExecutionEscrow} from "../src/BestExecutionEscrow.sol";
import {FeeToken, MockToken, OwnedWallet} from "./Mocks.sol";

contract EscrowTestBase is Test {
    BestExecutionEscrow internal escrow;
    MockToken internal token;

    uint256 internal buyerKey = 0xB0B;
    address internal buyer;
    address internal seller = makeAddr("seller");
    address internal registrar = makeAddr("registrar");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant ORDER = keccak256("despell-hsp-flow:flow-1");
    bytes32 internal constant PROMISE = keccak256("promise");
    uint256 internal constant FEE = 100_000; // 0.10 at 6 decimals
    uint64 internal deadline;

    function setUp() public virtual {
        buyer = vm.addr(buyerKey);
        token = new MockToken();
        escrow = new BestExecutionEscrow(IERC20(address(token)), registrar);
        deadline = uint64(block.timestamp + 1 days);
    }

    /// HSP pays the fee into the escrow, then the registrar opens the order.
    function _payAndRegister(bytes32 orderId, address who, uint256 amount) internal {
        token.mint(address(escrow), amount);
        vm.prank(registrar);
        escrow.register(orderId, who, seller, amount, PROMISE, deadline);
    }

    function _tca(int32 diffBps) internal pure returns (BestExecutionEscrow.TcaRecord memory) {
        return BestExecutionEscrow.TcaRecord({
            chainId: 8453,
            blockNumber: 64_143_677,
            routeHash: keccak256("sold route"),
            bestRouteHash: keccak256("best route"),
            routeOut: 2_988_771_109_861_173,
            bestOut: 2_992_061_196_705_524,
            diffBps: diffBps
        });
    }

    function _verdict(bytes32 orderId, address who, BestExecutionEscrow.VerdictKind kind, uint16 share)
        internal
        view
        returns (BestExecutionEscrow.Verdict memory)
    {
        return BestExecutionEscrow.Verdict({
            orderId: orderId,
            buyer: who,
            promiseHash: PROMISE,
            settlementChainId: block.chainid,
            escrow: address(escrow),
            kind: kind,
            sellerShareBps: share,
            tca: _tca(kind == BestExecutionEscrow.VerdictKind.Buy ? int32(0) : int32(-11))
        });
    }

    function _sign(uint256 key, BestExecutionEscrow.Verdict memory v) internal view returns (bytes memory) {
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(key, escrow.verdictDigest(v));
        return abi.encodePacked(r, s, sv);
    }
}

contract BestExecutionEscrowTest is EscrowTestBase {
    // ------------------------------------------------------------------ the three verdicts

    function test_Buy_PaysSellerAll() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        vm.prank(stranger); // anyone may send the buyer's verdict
        escrow.settle(v, _sign(buyerKey, v));
        assertEq(token.balanceOf(seller), FEE);
        assertEq(token.balanceOf(buyer), 0);
        assertEq(escrow.totalLocked(), 0);
        assertEq(uint8(escrow.orders(ORDER, buyer).status), uint8(BestExecutionEscrow.Status.Settled));
    }

    function test_Partial_SplitsBySellerShareBps() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Partial, 7_800);
        escrow.settle(v, _sign(buyerKey, v));
        assertEq(token.balanceOf(seller), 78_000);
        assertEq(token.balanceOf(buyer), 22_000);
    }

    function test_Refund_ReturnsBuyerAll() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Refund, 0);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit BestExecutionEscrow.Settled(ORDER, buyer, seller, BestExecutionEscrow.VerdictKind.Refund, 0, 0, FEE);
        escrow.settle(v, _sign(buyerKey, v));
        assertEq(token.balanceOf(buyer), FEE);
        assertEq(token.balanceOf(seller), 0);
    }

    function test_SettleEmitsTheTcaRecord() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Partial, 7_800);
        BestExecutionEscrow.TcaRecord memory t = v.tca;
        vm.expectEmit(true, true, false, true, address(escrow));
        emit BestExecutionEscrow.TcaRecorded(
            ORDER,
            buyer,
            t.chainId,
            t.blockNumber,
            t.routeHash,
            t.bestRouteHash,
            t.routeOut,
            t.bestOut,
            t.diffBps,
            escrow.hashTcaRecord(t)
        );
        escrow.settle(v, _sign(buyerKey, v));
    }

    // ------------------------------------------------------------------ refusals

    function test_WrongSigner_Reverts() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Refund, 0);
        bytes memory forged = _sign(0x5E11E2, v); // the seller would love a buy, but cannot sign for the buyer
        vm.expectRevert(BestExecutionEscrow.BadSignature.selector);
        escrow.settle(v, forged);
    }

    function test_SameVerdictTwice_Reverts() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        escrow.settle(v, sig);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.OrderNotOpen.selector, ORDER, buyer));
        escrow.settle(v, sig);
    }

    function test_ShareMustMatchKind() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Partial, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        vm.expectRevert(
            abi.encodeWithSelector(
                BestExecutionEscrow.ShareDoesNotMatchKind.selector, BestExecutionEscrow.VerdictKind.Partial, 10_000
            )
        );
        escrow.settle(v, sig);
        v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 9_999);
        sig = _sign(buyerKey, v);
        vm.expectRevert(
            abi.encodeWithSelector(
                BestExecutionEscrow.ShareDoesNotMatchKind.selector, BestExecutionEscrow.VerdictKind.Buy, 9_999
            )
        );
        escrow.settle(v, sig);
    }

    function test_PromiseMustMatchTheOrder() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        v.promiseHash = keccak256("another promise");
        bytes memory sig = _sign(buyerKey, v);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.PromiseMismatch.selector, ORDER));
        escrow.settle(v, sig);
    }

    /// A verdict names the escrow and chain that split the money; the same signature cannot settle another deployment.
    function test_VerdictSettlesOnlyTheEscrowItNames() public {
        BestExecutionEscrow other = new BestExecutionEscrow(IERC20(address(token)), registrar);
        _payAndRegister(ORDER, buyer, FEE);
        token.mint(address(other), FEE);
        vm.prank(registrar);
        other.register(ORDER, buyer, seller, FEE, PROMISE, deadline);

        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        vm.expectRevert(
            abi.encodeWithSelector(BestExecutionEscrow.WrongSettlement.selector, block.chainid, address(escrow))
        );
        other.settle(v, sig);
        escrow.settle(v, sig);

        BestExecutionEscrow.Verdict memory otherChain =
            _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        otherChain.escrow = address(other);
        otherChain.settlementChainId = 177;
        bytes memory sig2 = _sign(buyerKey, otherChain);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.WrongSettlement.selector, 177, address(other)));
        other.settle(otherChain, sig2);
    }

    function test_RefundExpired_AnyoneAfterDeadline() public {
        _payAndRegister(ORDER, buyer, FEE);
        vm.warp(deadline + 1);
        vm.prank(stranger);
        escrow.refundExpired(ORDER, buyer);
        assertEq(token.balanceOf(buyer), FEE);
        assertEq(uint8(escrow.orders(ORDER, buyer).status), uint8(BestExecutionEscrow.Status.Expired));
        // A verdict after the deadline does nothing.
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.OrderNotOpen.selector, ORDER, buyer));
        escrow.settle(v, sig);
    }

    function test_RefundExpired_BeforeDeadline_Reverts() public {
        _payAndRegister(ORDER, buyer, FEE);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.NotExpired.selector, ORDER, deadline));
        escrow.refundExpired(ORDER, buyer);
    }

    function test_VerdictAfterDeadline_Reverts() public {
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.VerdictAfterDeadline.selector, ORDER, deadline));
        escrow.settle(v, sig);
    }

    // ------------------------------------------------------------------ registering

    function test_RegisterOverUnregisteredBalance_Reverts() public {
        _payAndRegister(ORDER, buyer, FEE);
        // Locked money cannot back a second order.
        vm.prank(registrar);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.UnregisteredBalanceTooLow.selector, 0, FEE));
        escrow.register(keccak256("flow-2"), buyer, seller, FEE, PROMISE, deadline);
    }

    function test_OnlyRegistrarRegisters() public {
        token.mint(address(escrow), FEE);
        vm.prank(stranger);
        vm.expectRevert(BestExecutionEscrow.NotRegistrar.selector);
        escrow.register(ORDER, stranger, seller, FEE, PROMISE, deadline);
    }

    function test_NoRegistrar_RegisterIsOff() public {
        BestExecutionEscrow recordOnly = new BestExecutionEscrow(IERC20(address(token)), address(0));
        token.mint(address(recordOnly), FEE);
        vm.prank(address(0));
        vm.expectRevert(BestExecutionEscrow.NotRegistrar.selector);
        recordOnly.register(ORDER, buyer, seller, FEE, PROMISE, deadline);
    }

    function test_RegisterRefusesBadOrders() public {
        token.mint(address(escrow), FEE * 3);
        vm.startPrank(registrar);
        vm.expectRevert(BestExecutionEscrow.ZeroAmount.selector);
        escrow.register(ORDER, buyer, seller, 0, PROMISE, deadline);
        vm.expectRevert(BestExecutionEscrow.ZeroAddress.selector);
        escrow.register(ORDER, address(0), seller, FEE, PROMISE, deadline);
        vm.expectRevert(
            abi.encodeWithSelector(BestExecutionEscrow.DeadlineNotInFuture.selector, uint64(block.timestamp))
        );
        escrow.register(ORDER, buyer, seller, FEE, PROMISE, uint64(block.timestamp));
        escrow.register(ORDER, buyer, seller, FEE, PROMISE, deadline);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.OrderExists.selector, ORDER, buyer));
        escrow.register(ORDER, buyer, seller, FEE, PROMISE, deadline);
        vm.stopPrank();
    }

    function test_TokenWithoutCode_Reverts() public {
        vm.expectRevert(BestExecutionEscrow.TokenHasNoCode.selector);
        new BestExecutionEscrow(IERC20(makeAddr("no code")), registrar);
    }

    // ------------------------------------------------------------------ direct payment

    function test_Deposit_ThenSettle() public {
        token.mint(buyer, FEE);
        vm.startPrank(buyer);
        token.approve(address(escrow), FEE);
        escrow.deposit(ORDER, seller, FEE, PROMISE, deadline);
        vm.stopPrank();
        assertEq(escrow.totalLocked(), FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Partial, 4_800);
        escrow.settle(v, _sign(buyerKey, v));
        assertEq(token.balanceOf(seller), 48_000);
        assertEq(token.balanceOf(buyer), 52_000);
    }

    function test_DepositOfAFeeToken_Reverts() public {
        FeeToken fee = new FeeToken();
        BestExecutionEscrow e = new BestExecutionEscrow(IERC20(address(fee)), registrar);
        fee.mint(buyer, FEE);
        vm.startPrank(buyer);
        fee.approve(address(e), FEE);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.DepositAmountMismatch.selector, FEE - 1, FEE));
        e.deposit(ORDER, seller, FEE, PROMISE, deadline);
        vm.stopPrank();
    }

    /// A stranger's own deposit under the same order id is another pair: it does not block the real buyer.
    function test_OrderIdOfAnotherBuyerDoesNotBlock() public {
        token.mint(stranger, 1);
        vm.startPrank(stranger);
        token.approve(address(escrow), 1);
        escrow.deposit(ORDER, seller, 1, PROMISE, deadline);
        vm.stopPrank();
        _payAndRegister(ORDER, buyer, FEE);
        assertEq(escrow.orders(ORDER, buyer).amount, FEE);
    }

    // ------------------------------------------------------------------ recording

    function test_Record_EmitsWithoutMovingMoney() public {
        token.mint(address(escrow), FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Partial, 7_800);
        v.settlementChainId = 11_155_111;
        v.escrow = makeAddr("settlement escrow");
        bytes memory sig = _sign(buyerKey, v);
        bytes32 settleTx = keccak256("settle tx");
        vm.expectEmit(true, true, false, true, address(escrow));
        emit BestExecutionEscrow.Recorded(
            ORDER,
            buyer,
            BestExecutionEscrow.VerdictKind.Partial,
            7_800,
            PROMISE,
            11_155_111,
            v.escrow,
            "HSP QA Ethereum Sepolia",
            settleTx
        );
        vm.prank(buyer);
        escrow.record(v, sig, "HSP QA Ethereum Sepolia", settleTx);
        assertTrue(escrow.recorded(ORDER, buyer));
        assertEq(token.balanceOf(address(escrow)), FEE);
        assertEq(escrow.totalLocked(), 0);

        vm.prank(registrar);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionEscrow.AlreadyRecorded.selector, ORDER, buyer));
        escrow.record(v, sig, "HSP QA Ethereum Sepolia", settleTx);
    }

    function test_RecordOfASimulatedPayment() public {
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Refund, 0);
        v.escrow = address(0);
        bytes memory sig = _sign(buyerKey, v);
        vm.prank(buyer);
        escrow.record(v, sig, "HSP QA simulated", bytes32(0));
        assertTrue(escrow.recorded(ORDER, buyer));
    }

    /// The settlement reference is not signed, so only the buyer or the registrar may record a buyer's verdict.
    function test_RecordCannotBeSquattedByAStranger() public {
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        vm.prank(stranger);
        vm.expectRevert(BestExecutionEscrow.NotRecorder.selector);
        escrow.record(v, sig, "wrong", keccak256("wrong"));

        // A stranger's verdict naming themselves lands on their own pair only.
        uint256 strangerKey = 0x5;
        address s = vm.addr(strangerKey);
        BestExecutionEscrow.Verdict memory fake = _verdict(ORDER, s, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory fakeSig = _sign(strangerKey, fake);
        vm.prank(s);
        escrow.record(fake, fakeSig, "fake", bytes32(0));
        vm.prank(registrar);
        escrow.record(v, sig, "HSP QA Ethereum Sepolia", keccak256("settle tx"));
        assertTrue(escrow.recorded(ORDER, buyer));
    }

    function test_RecordRefusesBadNetworkNames() public {
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(buyerKey, v);
        vm.startPrank(buyer);
        vm.expectRevert(BestExecutionEscrow.BadNetworkName.selector);
        escrow.record(v, sig, "", bytes32(0));
        vm.expectRevert(BestExecutionEscrow.BadNetworkName.selector);
        escrow.record(v, sig, "0123456789012345678901234567890123456789012345678901234567890123456789", bytes32(0));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ contract wallets

    function test_ContractWalletBuyer_SignsThroughERC1271() public {
        uint256 ownerKey = 0xA11CE;
        OwnedWallet wallet = new OwnedWallet(vm.addr(ownerKey));
        _payAndRegister(ORDER, address(wallet), FEE);
        BestExecutionEscrow.Verdict memory v =
            _verdict(ORDER, address(wallet), BestExecutionEscrow.VerdictKind.Refund, 0);
        escrow.settle(v, _sign(ownerKey, v));
        assertEq(token.balanceOf(address(wallet)), FEE);
    }

    // ------------------------------------------------------------------ shared vectors (hsk/test/market.test.ts)

    function test_SharedVectors_MatchTheTypeScriptSide() public view {
        assertEq(escrow.DOMAIN_SEPARATOR(), 0x07a52cd8fa76bf3aefdf141eecda0039e22674104bee690ea9d3b291ba2362d5);
        assertEq(escrow.TCA_RECORD_TYPEHASH(), 0x1101f7d6d17c9d04848553d80e6ddb7b9aafa5fc69463be1e58c55decb8aebaa);
        assertEq(escrow.hashTcaRecord(_tca(-11)), 0x0bc27bd0ff65284a5d43de17786271017e2a0860f8ea376403165b2f7792b4d8);
        BestExecutionEscrow.Verdict memory v = BestExecutionEscrow.Verdict({
            orderId: keccak256("despell-hsp-flow:sim_vector"),
            buyer: 0x00000000000000000000000000000000000000B1,
            promiseHash: keccak256("promise"),
            settlementChainId: 11_155_111,
            escrow: 0x00000000000000000000000000000000000000E5,
            kind: BestExecutionEscrow.VerdictKind.Partial,
            sellerShareBps: 7_800,
            tca: _tca(-11)
        });
        assertEq(escrow.verdictDigest(v), 0x205570f779b77b7928145233f721116edfdd2980468257cc6856dcb202d49c00);
    }

    function test_RouteHash_IsTheTcaRouteIdentity() public view {
        bytes memory data = hex"1234";
        assertEq(
            escrow.routeHash(address(0xAA), data, 0), keccak256(abi.encode(address(0xAA), keccak256(data), uint256(0)))
        );
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_SettleSplitsExactly(uint96 amount, uint16 share) public {
        amount = uint96(bound(amount, 1, type(uint96).max));
        share = uint16(bound(share, 1, 9_999));
        _payAndRegister(ORDER, buyer, amount);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Partial, share);
        escrow.settle(v, _sign(buyerKey, v));
        assertEq(token.balanceOf(seller), uint256(amount) * share / 10_000);
        assertEq(token.balanceOf(seller) + token.balanceOf(buyer), amount);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testFuzz_NoOneButTheBuyerSigns(uint256 key) public {
        // The secp256k1 group order minus one: the largest valid private key, a public curve constant.
        key = bound(key, 1, 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140); // secret-scan: allow
        vm.assume(key != buyerKey);
        _payAndRegister(ORDER, buyer, FEE);
        BestExecutionEscrow.Verdict memory v = _verdict(ORDER, buyer, BestExecutionEscrow.VerdictKind.Buy, 10_000);
        bytes memory sig = _sign(key, v);
        vm.expectRevert(BestExecutionEscrow.BadSignature.selector);
        escrow.settle(v, sig);
    }
}

/// Drives the escrow with random registrations, deposits, verdicts and refunds.
contract EscrowHandler is Test {
    BestExecutionEscrow internal escrow;
    MockToken internal token;
    address internal registrar;
    uint256[] internal keys;
    bytes32[] public openOrders;
    mapping(bytes32 => address) public buyerOf;
    uint256 public paidIn;
    uint256 public paidOut;
    uint256 internal nonce;

    constructor(BestExecutionEscrow escrow_, MockToken token_, address registrar_) {
        escrow = escrow_;
        token = token_;
        registrar = registrar_;
        for (uint256 i = 1; i <= 3; i++) {
            keys.push(0x1000 + i);
        }
    }

    function registerPaid(uint96 amount, uint8 who) external {
        amount = uint96(bound(amount, 1, 1e12));
        address buyer = vm.addr(keys[who % keys.length]);
        bytes32 orderId = keccak256(abi.encode("flow", nonce++));
        token.mint(address(escrow), amount);
        paidIn += amount;
        vm.prank(registrar);
        escrow.register(orderId, buyer, address(0x5e11e2), amount, keccak256("p"), uint64(block.timestamp + 1 hours));
        openOrders.push(orderId);
        buyerOf[orderId] = buyer;
    }

    function depositDirect(uint96 amount, uint8 who) external {
        amount = uint96(bound(amount, 1, 1e12));
        address buyer = vm.addr(keys[who % keys.length]);
        bytes32 orderId = keccak256(abi.encode("deposit", nonce++));
        token.mint(buyer, amount);
        paidIn += amount;
        vm.startPrank(buyer);
        token.approve(address(escrow), amount);
        escrow.deposit(orderId, address(0x5e11e2), amount, keccak256("p"), uint64(block.timestamp + 1 hours));
        vm.stopPrank();
        openOrders.push(orderId);
        buyerOf[orderId] = buyer;
    }

    function settleOne(uint256 index, uint16 share) external {
        if (openOrders.length == 0) return;
        bytes32 orderId = openOrders[index % openOrders.length];
        address buyer = buyerOf[orderId];
        if (
            uint8(escrow.orders(orderId, buyer).status) != 1 || block.timestamp > escrow.orders(orderId, buyer).deadline
        ) return;
        share = uint16(bound(share, 0, 10_000));
        BestExecutionEscrow.VerdictKind kind = share == 10_000
            ? BestExecutionEscrow.VerdictKind.Buy
            : share == 0 ? BestExecutionEscrow.VerdictKind.Refund : BestExecutionEscrow.VerdictKind.Partial;
        BestExecutionEscrow.Verdict memory v = BestExecutionEscrow.Verdict({
            orderId: orderId,
            buyer: buyer,
            promiseHash: keccak256("p"),
            settlementChainId: block.chainid,
            escrow: address(escrow),
            kind: kind,
            sellerShareBps: share,
            tca: BestExecutionEscrow.TcaRecord(8453, 1, bytes32(0), bytes32(0), 0, 0, 0)
        });
        uint256 key;
        for (uint256 i = 0; i < keys.length; i++) {
            if (vm.addr(keys[i]) == buyer) key = keys[i];
        }
        (uint8 sv, bytes32 r, bytes32 s) = vm.sign(key, escrow.verdictDigest(v));
        uint256 amount = escrow.orders(orderId, buyer).amount;
        escrow.settle(v, abi.encodePacked(r, s, sv));
        paidOut += amount;
    }

    function expireOne(uint256 index) external {
        if (openOrders.length == 0) return;
        bytes32 orderId = openOrders[index % openOrders.length];
        address buyer = buyerOf[orderId];
        if (uint8(escrow.orders(orderId, buyer).status) != 1) return;
        vm.warp(escrow.orders(orderId, buyer).deadline + 1);
        uint256 amount = escrow.orders(orderId, buyer).amount;
        escrow.refundExpired(orderId, buyer);
        paidOut += amount;
    }

    function openCount() external view returns (uint256) {
        return openOrders.length;
    }
}

contract BestExecutionEscrowInvariantTest is Test {
    BestExecutionEscrow internal escrow;
    MockToken internal token;
    EscrowHandler internal handler;

    function setUp() public {
        token = new MockToken();
        address registrar = makeAddr("registrar");
        escrow = new BestExecutionEscrow(IERC20(address(token)), registrar);
        handler = new EscrowHandler(escrow, token, registrar);
        targetContract(address(handler));
    }

    /// Open orders never claim more than the escrow holds.
    function invariant_lockedNeverExceedsBalance() public view {
        assertLe(escrow.totalLocked(), token.balanceOf(address(escrow)));
    }

    /// Everything paid in is either still locked or was paid out exactly once.
    function invariant_moneyIsConserved() public view {
        assertEq(handler.paidIn(), escrow.totalLocked() + handler.paidOut());
        assertEq(token.balanceOf(address(escrow)), escrow.totalLocked());
    }
}
