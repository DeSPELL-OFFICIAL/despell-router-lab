/*
  The escrow `register` on the settlement chain (contracts/src/BestExecutionEscrow.sol).

  The registrar turns an HSP payment into the escrow into one order. The
  escrow cannot tell whose tokens arrived, so before registering this module
  checks all of the following and registers nothing if any fails (fail
  closed):

  1. `query_payment` says payment-safe or later, and `attribution_verified` is
     exactly true.
  2. The payment's recipient and token are this flow's escrow and token, and
     its payer is the address the person confirmed at `prepare_payment`.
  3. The payment transaction (`payment.tx_signature`), read straight from the
     settlement RPC, succeeded and holds exactly one token `Transfer(payer ->
     escrow)`. The order amount is that log's value (never HSP's decimal
     figure), at most `token_total_raw`.
  4. This flow is the first to claim the payment's reference keys (flow id,
     payment request id, payment tx hash; flow-store.ts).
  5. The RPC's chain id and the escrow's `TOKEN()` and `REGISTRAR()` match.

  The register arguments are pinned on disk before sending, and a resend uses
  the same (order id, buyer) pair: the contract opens a pair once, so a resend
  after a restart is refused on chain. The order id follows from the flow id
  (`orderIdForFlow`).
*/

import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  http,
  isAddressEqual,
  isHex,
  parseAbi,
  size,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { registerKeysFor, type FlowRecord, type FlowStore } from "./flow-store.ts";
import { paymentAllowsRegister } from "./payment-status.ts";
import { safeErrorText } from "./safe-error.ts";

export const REGISTRAR_ESCROW_ABI = parseAbi([
  "struct Order { address buyer; uint64 deadline; uint8 status; address seller; uint256 amount; bytes32 promiseHash; }",
  "function register(bytes32 orderId, address buyer, address seller, uint256 amount, bytes32 promiseHash, uint64 deadline)",
  "function orders(bytes32 orderId, address buyer) view returns (Order)",
  "function TOKEN() view returns (address)",
  "function REGISTRAR() view returns (address)",
  "function unregisteredBalance() view returns (uint256)",
  "event Registered(bytes32 indexed orderId, address indexed buyer, address indexed seller, uint256 amount, bytes32 promiseHash, uint64 deadline)",
  "error NotRegistrar()",
  "error ZeroAddress()",
  "error ZeroAmount()",
  "error DeadlineNotInFuture(uint64 deadline)",
  "error OrderExists(bytes32 orderId, address buyer)",
  "error UnregisteredBalanceTooLow(uint256 available, uint256 amount)",
]);

/** EIP-3009 tokens (Circle USDC): true once the authorization was used or cancelled. */
export const EIP3009_ABI = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);

export const ERC20_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** The verdict window: a day from registering. After it anyone may refund the buyer (`refundExpired`). */
export const VERDICT_WINDOW_SEC = 24 * 60 * 60;

/** A sent register not confirmed within this time may be sent again with the same pinned arguments. */
export const REGISTER_RESEND_AFTER_MS = 10 * 60_000;

/** Escrow order status: 0 None, 1 Open, 2 Settled, 3 Expired. */
export const ORDER_STATUS_NONE = 0;

export type RegisterArgs = { orderId: Hex; buyer: Address; seller: Address; amount: bigint; promiseHash: Hex; deadline: bigint };

export type EscrowChain = {
  chainId(): Promise<number>;
  escrowToken(): Promise<Address>;
  escrowRegistrar(): Promise<Address>;
  tokenBalance(token: Address, owner: Address): Promise<bigint>;
  tokenDecimals(token: Address): Promise<number>;
  paymentTransfers(
    txHash: Hex,
    filter: { token: Address; to: Address },
  ): Promise<{ status: "success" | "reverted" | "missing"; transfers: { from: Address; value: bigint }[] }>;
  order(orderId: Hex, buyer: Address): Promise<{ status: number; seller: Address; amount: bigint; promiseHash: Hex }>;
  sendRegister(args: RegisterArgs): Promise<Hex>;
  waitRegister(txHash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint; registered: boolean }>;
  /** The latest block's timestamp and, read at that same block, whether the EIP-3009 authorization was used or cancelled. */
  authorization(token: Address, authorizer: Address, nonce: Hex): Promise<{ used: boolean; blockTimestamp: bigint }>;
};

/** A setting does not match (chain, token, registrar), or the payment is not visible yet. The ledger is left as it is. */
export class RegistrarNotReady extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistrarNotReady";
  }
}

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return isAddressEqual(a as Address, b as Address);
  } catch {
    return false;
  }
}

type RegisterRecord = NonNullable<FlowRecord["register"]>;

/** Writes only the register field over the latest record on disk; a payment field changed meanwhile is kept. */
function commitRegister(store: FlowStore, flow: FlowRecord, register: RegisterRecord): FlowRecord {
  const latest = store.get(flow.flowId) ?? flow;
  const next: FlowRecord = { ...latest, register };
  store.put(next);
  return next;
}

function refuse(flow: FlowRecord, store: FlowStore, reason: string, now: number): FlowRecord {
  return commitRegister(store, flow, {
    state: "refused",
    orderId: flow.register?.orderId ?? flow.orderId,
    buyer: flow.register?.buyer ?? flow.prepared?.payer ?? "",
    seller: flow.register?.seller ?? flow.promise.seller,
    amount: flow.register?.amount ?? "0",
    promiseHash: flow.register?.promiseHash ?? flow.promiseHash,
    deadline: flow.register?.deadline ?? "0",
    paymentTx: flow.register?.paymentTx ?? flow.payment?.txHash ?? "",
    txHash: flow.register?.txHash ?? null,
    blockNumber: flow.register?.blockNumber ?? null,
    reason,
    updatedAt: now,
  });
}

/** What keeps the relay from registering on this chain, or null. */
export async function registrarReadiness(chain: EscrowChain, want: { chainId: number; token: Address; registrar: Address }): Promise<string | null> {
  const [chainId, token, registrar] = await Promise.all([chain.chainId(), chain.escrowToken(), chain.escrowRegistrar()]);
  if (chainId !== want.chainId) return `settlement RPC is chain ${chainId}, the order expects chain ${want.chainId}`;
  if (!isAddressEqual(token, want.token)) return "escrow TOKEN() is not the order token";
  if (!isAddressEqual(registrar, want.registrar)) return "escrow REGISTRAR() is not this relay's registrar key";
  return null;
}

export type RegisterContext = { store: FlowStore; chain: EscrowChain; registrar: Address; nowMs: number };

/** Is the (order id, buyer) pair open on chain, and with the pinned values? */
async function pairOnChain(chain: EscrowChain, args: RegisterArgs): Promise<"none" | "same" | "different"> {
  const order = await chain.order(args.orderId, args.buyer);
  if (order.status === ORDER_STATUS_NONE) return "none";
  const same = order.amount === args.amount && isAddressEqual(order.seller, args.seller) && order.promiseHash.toLowerCase() === args.promiseHash.toLowerCase();
  return same ? "same" : "different";
}

/**
  Registers one confirmed payment's escrow order. A flow already done (confirmed, refused) or not ready yet comes back
  unchanged. However often it is called for one flow, at most one register transaction lands.
*/
export async function registerOnce(flow: FlowRecord, context: RegisterContext): Promise<FlowRecord> {
  const { store, chain, nowMs } = context;
  if (flow.register && (flow.register.state === "confirmed" || flow.register.state === "refused")) return flow;
  const payment = flow.payment;
  if (!payment || !paymentAllowsRegister(payment)) return flow;
  const prepared = flow.prepared;
  if (!prepared) return refuse(flow, store, "the flow has no prepared payer to compare with", nowMs);

  // A field not given yet is waited for (the next query looks again); a field given with another value is refused.
  if (!payment.payTo) throw new RegistrarNotReady("query_payment gave no to_pay_address yet");
  if (!sameAddress(payment.payTo, flow.payTo)) return refuse(flow, store, "query_payment pay-to address is not the escrow", nowMs);
  if (payment.tokenAddress && !sameAddress(payment.tokenAddress, flow.tokenAddress)) return refuse(flow, store, "query_payment token is not the order token", nowMs);
  if (payment.payer && !sameAddress(payment.payer, prepared.payer)) return refuse(flow, store, "query_payment payer is not the confirmed payer", nowMs);
  const paymentTx = payment.txHash;
  if (!paymentTx) throw new RegistrarNotReady("query_payment gave no tx_signature yet");
  if (!isHex(paymentTx, { strict: true }) || size(paymentTx) !== 32) return refuse(flow, store, "query_payment tx_signature is not a 32-byte transaction hash", nowMs);

  const claim = store.claimRegisterKeys(flow.flowId, registerKeysFor({ flowId: flow.flowId, paymentRequestId: flow.paymentRequestId, paymentTx }));
  if (!claim.ok) return refuse(flow, store, `payment reference ${claim.key} is already registered by flow ${claim.heldBy}`, nowMs);

  const notReady = await registrarReadiness(chain, { chainId: flow.chainId, token: flow.tokenAddress as Address, registrar: context.registrar });
  if (notReady) throw new RegistrarNotReady(notReady);

  let current = flow;
  if (!current.register) {
    const onChain = await chain.paymentTransfers(paymentTx, { token: flow.tokenAddress as Address, to: flow.payTo as Address });
    // The RPC may not have seen the transaction yet (node lag): not a refusal, look again later.
    if (onChain.status === "missing") throw new RegistrarNotReady("payment transaction is not on the settlement RPC yet");
    if (onChain.status !== "success") return refuse(flow, store, `payment transaction is ${onChain.status} on the settlement chain`, nowMs);
    const fromPayer = onChain.transfers.filter((t) => sameAddress(t.from, prepared.payer));
    if (fromPayer.length !== 1) return refuse(flow, store, `payment transaction has ${fromPayer.length} token transfers from the payer to the escrow, expected 1`, nowMs);
    const amount = fromPayer[0]!.value;
    if (amount <= 0n) return refuse(flow, store, "payment transfer amount is zero", nowMs);
    if (amount > BigInt(prepared.tokenTotalRaw)) return refuse(flow, store, "payment transfer is larger than token_total_raw", nowMs);
    current = commitRegister(store, flow, {
      state: "pending",
      orderId: flow.orderId,
      buyer: prepared.payer,
      seller: flow.promise.seller,
      amount: amount.toString(),
      promiseHash: flow.promiseHash,
      deadline: (BigInt(Math.floor(nowMs / 1000)) + BigInt(VERDICT_WINDOW_SEC)).toString(),
      paymentTx,
      txHash: null,
      blockNumber: null,
      reason: null,
      updatedAt: nowMs,
    });
  }

  const pinned = current.register!;
  const args: RegisterArgs = {
    orderId: pinned.orderId as Hex,
    buyer: pinned.buyer as Address,
    seller: pinned.seller as Address,
    amount: BigInt(pinned.amount),
    promiseHash: pinned.promiseHash as Hex,
    deadline: BigInt(pinned.deadline),
  };

  // Did an earlier send land (a restart)? If the pair is open, nothing is sent again.
  const before = await pairOnChain(chain, args);
  if (before !== "none") {
    return commitRegister(store, current, {
      ...pinned,
      state: before === "same" ? "confirmed" : "refused",
      reason: before === "same" ? pinned.reason : "the escrow already has this order pair with other values",
      updatedAt: nowMs,
    });
  }
  // A send still waiting to be mined is not repeated; after a while the same pair may be sent again.
  if (pinned.state === "sent" && pinned.txHash && nowMs - pinned.updatedAt < REGISTER_RESEND_AFTER_MS) return current;

  // A pinned deadline about to pass would make the contract refuse: only the deadline is moved. The pair stays.
  const nowSec = BigInt(Math.floor(nowMs / 1000));
  if (args.deadline <= nowSec + 60n) {
    args.deadline = nowSec + BigInt(VERDICT_WINDOW_SEC);
    current = commitRegister(store, current, { ...pinned, deadline: args.deadline.toString(), updatedAt: nowMs });
  }

  let txHash: Hex;
  try {
    txHash = await chain.sendRegister(args);
  } catch (error) {
    return commitRegister(store, current, { ...current.register!, state: "failed", reason: `register was not sent: ${safeErrorText(error)}`, updatedAt: nowMs });
  }
  current = commitRegister(store, current, { ...current.register!, state: "sent", txHash, reason: null, updatedAt: nowMs });

  const receipt = await chain.waitRegister(txHash);
  if (receipt.status === "success" && receipt.registered) {
    return commitRegister(store, current, { ...current.register!, state: "confirmed", blockNumber: receipt.blockNumber.toString(), reason: null, updatedAt: nowMs });
  }
  // Reverted. An earlier send of the same pair may have landed meanwhile: read the chain again.
  const after = await pairOnChain(chain, args);
  return commitRegister(store, current, {
    ...current.register!,
    state: after === "same" ? "confirmed" : after === "different" ? "refused" : "failed",
    blockNumber: receipt.blockNumber.toString(),
    reason:
      after === "same"
        ? "this send reverted; an earlier send of the same order pair is on chain"
        : after === "different"
          ? "the escrow already has this order pair with other values"
          : "register transaction reverted",
    updatedAt: nowMs,
  });
}

/** Reads the settlement chain with viem and sends `register` with the registrar key, simulating it first. */
export function createViemEscrowChain(input: { rpcUrl: string; escrow: Address; registrarAccount: LocalAccount }): EscrowChain {
  const publicClient = createPublicClient({ transport: http(input.rpcUrl, { timeout: 20_000 }) });
  let chainIdCache: number | null = null;
  async function chainId(): Promise<number> {
    if (chainIdCache === null) chainIdCache = await publicClient.getChainId();
    return chainIdCache;
  }
  async function walletClient() {
    const id = await chainId();
    const chain = defineChain({ id, name: `settlement-${id}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } });
    return { chain, client: createWalletClient({ account: input.registrarAccount, chain, transport: http(input.rpcUrl, { timeout: 20_000 }) }) };
  }

  return {
    chainId,
    escrowToken: () => publicClient.readContract({ address: input.escrow, abi: REGISTRAR_ESCROW_ABI, functionName: "TOKEN" }),
    escrowRegistrar: () => publicClient.readContract({ address: input.escrow, abi: REGISTRAR_ESCROW_ABI, functionName: "REGISTRAR" }),
    tokenBalance: (token, owner) => publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] }),
    tokenDecimals: (token) => publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: "decimals" }),
    async paymentTransfers(txHash, filter) {
      let receipt;
      try {
        receipt = await publicClient.getTransactionReceipt({ hash: txHash });
      } catch {
        return { status: "missing", transfers: [] };
      }
      const transfers: { from: Address; value: bigint }[] = [];
      for (const log of receipt.logs) {
        if (!isAddressEqual(log.address, filter.token)) continue;
        try {
          const event = decodeEventLog({ abi: ERC20_ABI, data: log.data, topics: log.topics, eventName: "Transfer" });
          if (isAddressEqual(event.args.to, filter.to)) transfers.push({ from: event.args.from, value: event.args.value });
        } catch {
          // Not a Transfer.
        }
      }
      return { status: receipt.status === "success" ? "success" : "reverted", transfers };
    },
    async order(orderId, buyer) {
      const order = await publicClient.readContract({ address: input.escrow, abi: REGISTRAR_ESCROW_ABI, functionName: "orders", args: [orderId, buyer] });
      return { status: order.status, seller: order.seller, amount: order.amount, promiseHash: order.promiseHash };
    },
    async authorization(token, authorizer, nonce) {
      // Both at one block: nodes behind one RPC URL may be at different heights.
      const block = await publicClient.getBlock({ blockTag: "latest" });
      const used = await publicClient.readContract({ address: token, abi: EIP3009_ABI, functionName: "authorizationState", args: [authorizer, nonce], blockNumber: block.number });
      return { used, blockTimestamp: block.timestamp };
    },
    async sendRegister(args) {
      const { chain, client } = await walletClient();
      const { request } = await publicClient.simulateContract({
        account: input.registrarAccount,
        address: input.escrow,
        abi: REGISTRAR_ESCROW_ABI,
        functionName: "register",
        args: [args.orderId, args.buyer, args.seller, args.amount, args.promiseHash, args.deadline],
        chain,
      });
      return client.writeContract(request);
    },
    async waitRegister(txHash) {
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
      let registered = false;
      for (const log of receipt.logs) {
        if (!isAddressEqual(log.address, input.escrow)) continue;
        try {
          decodeEventLog({ abi: REGISTRAR_ESCROW_ABI, data: log.data, topics: log.topics, eventName: "Registered" });
          registered = true;
        } catch {
          // Another event.
        }
      }
      return { status: receipt.status === "success" ? "success" : "reverted", blockNumber: receipt.blockNumber, registered };
    },
  };
}
