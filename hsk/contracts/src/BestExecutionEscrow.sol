// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/**
 * @title BestExecutionEscrow
 * @notice Holds a route fee until the buyer's verdict on a best-execution promise, then pays it out by that verdict:
 *         all to the seller (buy), split (partial), or all back to the buyer (refund). The verdict carries the
 *         same-block comparison it was based on (the TCA record), and both are written as events.
 *
 *         The same bytecode serves two jobs:
 *         - on the settlement network, HSP pays fees into this contract and the registrar opens an order for each
 *           payment (`register`); a buyer can also pay directly (`deposit`). `settle` pays out by the verdict.
 *         - on HashKey Chain, `record` writes a verdict and its TCA without moving money, so the judgment of a sale
 *           settled elsewhere is public on HashKey Chain.
 *
 * Trust:
 * - The contract cannot see Base, so it does not judge the comparison: it checks that the order's buyer signed the
 *   verdict (EIP-712; ECDSA for accounts, ERC-1271 for contract wallets). The seller trusts the buyer's verdict; if
 *   no verdict comes, anyone may return the money to the buyer after the deadline.
 * - HSP moves tokens without a callback, so the contract cannot tell whose payment a token transfer was. The
 *   registrar (fixed at deployment, no setter) matches payments to orders. It can only open orders against the
 *   unregistered balance; it can never move money that is in an open order.
 * - No owner, no admin withdrawal, no pause, no proxy, no native coin.
 *
 * The verdict domain is {name, version} only, so one buyer signature serves `settle` on the settlement network and
 * `record` on HashKey Chain. The verdict itself names where money is split (`settlementChainId`, `escrow`), and
 * `settle` refuses a verdict that names another chain or contract.
 */
contract BestExecutionEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Verdict kinds. In EIP-712 this is a uint8.
    enum VerdictKind {
        Buy,
        Partial,
        Refund
    }

    /// @notice Order state. Once not None, the (orderId, buyer) pair is never opened again in this deployment.
    enum Status {
        None,
        Open,
        Settled,
        Expired
    }

    /// @notice The same-block comparison of one sale: the sold route and the best route measured at one block.
    struct TcaRecord {
        uint256 chainId;
        uint256 blockNumber;
        bytes32 routeHash;
        bytes32 bestRouteHash;
        uint256 routeOut;
        uint256 bestOut;
        int32 diffBps;
    }

    /// @notice The buyer's verdict on one order.
    struct Verdict {
        bytes32 orderId;
        address buyer;
        bytes32 promiseHash;
        uint256 settlementChainId;
        address escrow;
        VerdictKind kind;
        uint16 sellerShareBps;
        TcaRecord tca;
    }

    struct Order {
        address buyer;
        uint64 deadline;
        Status status;
        address seller;
        uint256 amount;
        bytes32 promiseHash;
    }

    string public constant DOMAIN_NAME = "DeSpellBestExecution";
    string public constant DOMAIN_VERSION = "1";
    bytes32 public constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version)");
    bytes32 public constant TCA_RECORD_TYPEHASH = keccak256(
        "TcaRecord(uint256 chainId,uint256 blockNumber,bytes32 routeHash,bytes32 bestRouteHash,uint256 routeOut,uint256 bestOut,int32 diffBps)"
    );
    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(bytes32 orderId,address buyer,bytes32 promiseHash,uint256 settlementChainId,address escrow,uint8 kind,uint16 sellerShareBps,TcaRecord tca)TcaRecord(uint256 chainId,uint256 blockNumber,bytes32 routeHash,bytes32 bestRouteHash,uint256 routeOut,uint256 bestOut,int32 diffBps)"
    );
    uint16 public constant BPS = 10_000;
    /// @notice Longest settlement network name `record` accepts.
    uint256 public constant MAX_NETWORK_NAME = 64;

    bytes32 public immutable DOMAIN_SEPARATOR;
    IERC20 public immutable TOKEN;
    /// @notice Opens orders for HSP payments and may write records. Zero disables `register` (a record-only chain).
    address public immutable REGISTRAR;

    /// @notice Sum of all open orders. The token balance never falls below it.
    uint256 public totalLocked;

    mapping(bytes32 key => Order) private _orders;
    mapping(bytes32 key => bool) private _recorded;

    event Registered(
        bytes32 indexed orderId,
        address indexed buyer,
        address indexed seller,
        uint256 amount,
        bytes32 promiseHash,
        uint64 deadline
    );
    event Deposited(
        bytes32 indexed orderId,
        address indexed buyer,
        address indexed seller,
        uint256 amount,
        bytes32 promiseHash,
        uint64 deadline
    );
    event Settled(
        bytes32 indexed orderId,
        address indexed buyer,
        address indexed seller,
        VerdictKind kind,
        uint16 sellerShareBps,
        uint256 sellerAmount,
        uint256 buyerAmount
    );
    event ExpiredRefund(bytes32 indexed orderId, address indexed buyer, uint256 amount);
    event Recorded(
        bytes32 indexed orderId,
        address indexed buyer,
        VerdictKind kind,
        uint16 sellerShareBps,
        bytes32 promiseHash,
        uint256 settlementChainId,
        address escrow,
        string settlementNetwork,
        bytes32 settlementTx
    );
    event TcaRecorded(
        bytes32 indexed orderId,
        address indexed buyer,
        uint256 chainId,
        uint256 blockNumber,
        bytes32 routeHash,
        bytes32 bestRouteHash,
        uint256 routeOut,
        uint256 bestOut,
        int32 diffBps,
        bytes32 tcaHash
    );

    error TokenHasNoCode();
    error NotRegistrar();
    error NotRecorder();
    error ZeroAddress();
    error ZeroAmount();
    error DeadlineNotInFuture(uint64 deadline);
    error OrderExists(bytes32 orderId, address buyer);
    error OrderNotOpen(bytes32 orderId, address buyer);
    error AlreadyRecorded(bytes32 orderId, address buyer);
    error UnregisteredBalanceTooLow(uint256 available, uint256 amount);
    error DepositAmountMismatch(uint256 received, uint256 amount);
    error WrongSettlement(uint256 settlementChainId, address escrow);
    error VerdictAfterDeadline(bytes32 orderId, uint64 deadline);
    error NotExpired(bytes32 orderId, uint64 deadline);
    error PromiseMismatch(bytes32 orderId);
    error ShareDoesNotMatchKind(VerdictKind kind, uint16 sellerShareBps);
    error BadSignature();
    error BadNetworkName();

    /**
     * @param token_ The one token this deployment holds. An address without code is refused.
     * @param registrar_ The registrar. Zero turns `register` off (a chain where HSP does not pay in).
     */
    constructor(IERC20 token_, address registrar_) {
        if (address(token_).code.length == 0) revert TokenHasNoCode();
        TOKEN = token_;
        REGISTRAR = registrar_;
        DOMAIN_SEPARATOR =
            keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(DOMAIN_NAME)), keccak256(bytes(DOMAIN_VERSION))));
    }

    // ------------------------------------------------------------------ opening orders

    /**
     * @notice Opens an order for tokens HSP already paid in. Registrar only.
     * @dev The unregistered balance (balance minus `totalLocked`) must cover `amount`, so registered orders can never
     *      add up to more than the balance. Registering one payment only once is the registrar's job (it keys each
     *      registration by the HSP payment reference).
     */
    function register(
        bytes32 orderId,
        address buyer,
        address seller,
        uint256 amount,
        bytes32 promiseHash,
        uint64 deadline
    ) external nonReentrant {
        if (REGISTRAR == address(0) || msg.sender != REGISTRAR) revert NotRegistrar();
        bytes32 key = _checkNewOrder(orderId, buyer, seller, amount, deadline);
        uint256 available = unregisteredBalance();
        if (available < amount) revert UnregisteredBalanceTooLow(available, amount);
        _open(key, buyer, seller, amount, promiseHash, deadline);
        emit Registered(orderId, buyer, seller, amount, promiseHash, deadline);
    }

    /**
     * @notice Pays a route fee directly: the caller is the buyer and approves `amount` first.
     * @dev A token that delivers less than `amount` (a transfer fee) is refused.
     */
    function deposit(bytes32 orderId, address seller, uint256 amount, bytes32 promiseHash, uint64 deadline)
        external
        nonReentrant
    {
        address buyer = msg.sender;
        bytes32 key = _checkNewOrder(orderId, buyer, seller, amount, deadline);
        _open(key, buyer, seller, amount, promiseHash, deadline);
        uint256 before = TOKEN.balanceOf(address(this));
        TOKEN.safeTransferFrom(buyer, address(this), amount);
        uint256 received = TOKEN.balanceOf(address(this)) - before;
        if (received != amount) revert DepositAmountMismatch(received, amount);
        emit Deposited(orderId, buyer, seller, amount, promiseHash, deadline);
    }

    // ------------------------------------------------------------------ closing orders

    /**
     * @notice Closes the open order (verdict.orderId, verdict.buyer) by the buyer's signed verdict. Anyone may send
     *         it; it works once.
     * @dev Checks, in order: open, settlement place (this chain and this contract), deadline, promise, kind and
     *      share, signature. The seller's share rounds down; the rest goes to the buyer.
     */
    function settle(Verdict calldata verdict, bytes calldata buyerSignature) external nonReentrant {
        bytes32 orderId = verdict.orderId;
        Order storage order = _orders[orderKey(orderId, verdict.buyer)];
        if (order.status != Status.Open) revert OrderNotOpen(orderId, verdict.buyer);
        if (verdict.settlementChainId != block.chainid || verdict.escrow != address(this)) {
            revert WrongSettlement(verdict.settlementChainId, verdict.escrow);
        }
        if (block.timestamp > order.deadline) revert VerdictAfterDeadline(orderId, order.deadline);
        if (verdict.promiseHash != order.promiseHash) revert PromiseMismatch(orderId);
        _checkShare(verdict.kind, verdict.sellerShareBps);
        bytes32 tcaHash = _checkSignature(verdict, buyerSignature);

        uint256 amount = order.amount;
        address seller = order.seller;
        order.status = Status.Settled;
        totalLocked -= amount;
        uint256 sellerAmount = amount * verdict.sellerShareBps / BPS;
        uint256 buyerAmount = amount - sellerAmount;

        emit Settled(orderId, verdict.buyer, seller, verdict.kind, verdict.sellerShareBps, sellerAmount, buyerAmount);
        _emitTca(verdict, tcaHash);
        if (sellerAmount > 0) TOKEN.safeTransfer(seller, sellerAmount);
        if (buyerAmount > 0) TOKEN.safeTransfer(verdict.buyer, buyerAmount);
    }

    /// @notice After the deadline, anyone returns an open order's money to its buyer.
    function refundExpired(bytes32 orderId, address buyer) external nonReentrant {
        Order storage order = _orders[orderKey(orderId, buyer)];
        if (order.status != Status.Open) revert OrderNotOpen(orderId, buyer);
        if (block.timestamp <= order.deadline) revert NotExpired(orderId, order.deadline);
        uint256 amount = order.amount;
        order.status = Status.Expired;
        totalLocked -= amount;
        emit ExpiredRefund(orderId, buyer, amount);
        TOKEN.safeTransfer(buyer, amount);
    }

    // ------------------------------------------------------------------ recording

    /**
     * @notice Writes a signed verdict and its TCA record without moving money, once per (orderId, buyer).
     * @param settlementNetwork Where the order was settled, e.g. "HSP QA Ethereum Sepolia" (1 to 64 bytes).
     * @param settlementTx The settle transaction there; zero when there was none (a simulated payment).
     * @dev Only the registrar or the verdict's buyer may record: the settlement reference is not covered by the
     *      signature, so a stranger must not be able to record a real signature with a wrong reference first.
     *      A stranger's fake verdict naming themselves as buyer lands on their own pair only.
     */
    function record(
        Verdict calldata verdict,
        bytes calldata buyerSignature,
        string calldata settlementNetwork,
        bytes32 settlementTx
    ) external nonReentrant {
        if ((REGISTRAR == address(0) || msg.sender != REGISTRAR) && msg.sender != verdict.buyer) revert NotRecorder();
        uint256 nameLength = bytes(settlementNetwork).length;
        if (nameLength == 0 || nameLength > MAX_NETWORK_NAME) revert BadNetworkName();
        bytes32 key = orderKey(verdict.orderId, verdict.buyer);
        if (_recorded[key]) revert AlreadyRecorded(verdict.orderId, verdict.buyer);
        _checkShare(verdict.kind, verdict.sellerShareBps);
        bytes32 tcaHash = _checkSignature(verdict, buyerSignature);
        _recorded[key] = true;
        emit Recorded(
            verdict.orderId,
            verdict.buyer,
            verdict.kind,
            verdict.sellerShareBps,
            verdict.promiseHash,
            verdict.settlementChainId,
            verdict.escrow,
            settlementNetwork,
            settlementTx
        );
        _emitTca(verdict, tcaHash);
    }

    // ------------------------------------------------------------------ views

    function orders(bytes32 orderId, address buyer) external view returns (Order memory) {
        return _orders[orderKey(orderId, buyer)];
    }

    function recorded(bytes32 orderId, address buyer) external view returns (bool) {
        return _recorded[orderKey(orderId, buyer)];
    }

    /// @notice One order is one (orderId, buyer) pair.
    function orderKey(bytes32 orderId, address buyer) public pure returns (bytes32) {
        return keccak256(abi.encode(orderId, buyer));
    }

    /// @notice Tokens held that no open order accounts for (HSP payments not registered yet).
    function unregisteredBalance() public view returns (uint256) {
        uint256 balance = TOKEN.balanceOf(address(this));
        return balance > totalLocked ? balance - totalLocked : 0;
    }

    /// @notice keccak256(abi.encode(to, keccak256(data), value)): the route identity used by the TCA record.
    function routeHash(address to, bytes calldata data, uint256 value) external pure returns (bytes32) {
        return keccak256(abi.encode(to, keccak256(data), value));
    }

    function hashTcaRecord(TcaRecord calldata tca) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TCA_RECORD_TYPEHASH,
                tca.chainId,
                tca.blockNumber,
                tca.routeHash,
                tca.bestRouteHash,
                tca.routeOut,
                tca.bestOut,
                tca.diffBps
            )
        );
    }

    function hashVerdict(Verdict calldata verdict) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                VERDICT_TYPEHASH,
                verdict.orderId,
                verdict.buyer,
                verdict.promiseHash,
                verdict.settlementChainId,
                verdict.escrow,
                uint8(verdict.kind),
                verdict.sellerShareBps,
                hashTcaRecord(verdict.tca)
            )
        );
    }

    /// @notice The EIP-712 digest the buyer signs.
    function verdictDigest(Verdict calldata verdict) public view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", DOMAIN_SEPARATOR, hashVerdict(verdict)));
    }

    // ------------------------------------------------------------------ internals

    function _checkNewOrder(bytes32 orderId, address buyer, address seller, uint256 amount, uint64 deadline)
        private
        view
        returns (bytes32 key)
    {
        if (buyer == address(0) || seller == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (deadline <= block.timestamp) revert DeadlineNotInFuture(deadline);
        key = orderKey(orderId, buyer);
        if (_orders[key].status != Status.None) revert OrderExists(orderId, buyer);
    }

    function _open(bytes32 key, address buyer, address seller, uint256 amount, bytes32 promiseHash, uint64 deadline)
        private
    {
        _orders[key] = Order({
            buyer: buyer,
            deadline: deadline,
            status: Status.Open,
            seller: seller,
            amount: amount,
            promiseHash: promiseHash
        });
        totalLocked += amount;
    }

    /// @dev Buy is 10000, refund 0, partial 1 to 9999.
    function _checkShare(VerdictKind kind, uint16 share) private pure {
        bool ok = (kind == VerdictKind.Buy && share == BPS) || (kind == VerdictKind.Refund && share == 0)
            || (kind == VerdictKind.Partial && share > 0 && share < BPS);
        if (!ok) revert ShareDoesNotMatchKind(kind, share);
    }

    function _checkSignature(Verdict calldata verdict, bytes calldata signature)
        private
        view
        returns (bytes32 tcaHash)
    {
        if (verdict.buyer == address(0)) revert ZeroAddress();
        if (!SignatureChecker.isValidSignatureNow(verdict.buyer, verdictDigest(verdict), signature)) {
            revert BadSignature();
        }
        tcaHash = hashTcaRecord(verdict.tca);
    }

    function _emitTca(Verdict calldata verdict, bytes32 tcaHash) private {
        TcaRecord calldata tca = verdict.tca;
        emit TcaRecorded(
            verdict.orderId,
            verdict.buyer,
            tca.chainId,
            tca.blockNumber,
            tca.routeHash,
            tca.bestRouteHash,
            tca.routeOut,
            tca.bestOut,
            tca.diffBps,
            tcaHash
        );
    }
}
