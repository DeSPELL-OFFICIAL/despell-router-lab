import { encodeFunctionData, erc20Abi, getAddress, hashTypedData, isAddress, keccak256, recoverTypedDataAddress, stringToHex, verifyTypedData } from "viem";
import type {
  CardMode,
  CommitmentCard,
  ComparisonCard,
  ComparisonRow,
  Hex,
  PaymentCard,
  Scene,
  SettleCard,
  SwapCardValues,
  ToolAnswer,
  TypedData,
  VerdictCard,
  VerdictKind,
} from "./types";
import { SCENES } from "./types";
import { toViemTypedData } from "./typed-data";

/*
  Stand-in tools with the exact answer shapes of hsk/README.md "Tool API",
  used by the chat page until the real tool runner (DES-656) lands in this
  app. Nothing here reads a chain or a vendor: every number is made up for
  the scene, and every card says so ("Stub tool · made-up numbers") and sets
  `stub: true`, which keeps every wallet button that would send a transaction
  off. The two signatures the flow asks for (the simulated HSP payment and
  the verdict) are typed data with no chain and no contract, so they cannot
  move any token.

  State lives in this process's memory, like the real runner's.
*/

const BASE = { id: 8453, name: "Base" } as const;
const USDC: Hex = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH: Hex = "0x4200000000000000000000000000000000000006";
const BLOCK = "64138020";
const FEE_RAW = "100000";
const ZERO_HASH: Hex = `0x${"0".repeat(64)}`;
const STUB_ROUTER: Hex = "0x000000000000000000000000000000000000de51";
const STUB_ESCROW: Hex = "0x000000000000000000000000000000000000e5c0";
const TTL_SECONDS = 600;

export const STUB_BADGE = "Stub tool · made-up numbers";
const HSP_BADGE = "HSP QA not allowed yet · simulated";

const MODE: CardMode = { hsp: "simulated", contracts: { settlement: "not_deployed", record177: "not_deployed" } };
const badges = (...more: string[]) => [STUB_BADGE, HSP_BADGE, ...more];

/** WETH per 1 USDC in wei, for the made-up quotes (about 3,000 USDC per WETH). */
const WEI_PER_USDC = 333_380_000_000_000n;

type Commitment = {
  id: string;
  scene: Scene;
  amountRaw: bigint;
  createdAt: number;
  card: CommitmentCard;
  payment?: { flowId: string; orderId: Hex; payer?: Hex; signature?: Hex; confirmed?: boolean; submitted?: boolean; polls: number };
  comparison?: ComparisonCard;
  verdict?: VerdictCard;
};

const store = new Map<string, Commitment>();
const flows = new Map<string, string>();

const err = (error: string, message: string): ToolAnswer => ({ ok: false, error, message });

function formatUnits(raw: bigint, decimals: number, places: number): string {
  const s = raw.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals, s.length - decimals + places).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
const usdc = (raw: bigint) => ({ raw: raw.toString(), formatted: formatUnits(raw, 6, 6), token: "USDC" });
const weth = (raw: bigint) => ({ raw: raw.toString(), formatted: formatUnits(raw, 18, 8), token: "WETH" });

/** The README's rule: any shortfall is at least -1 bps. */
export function diffBpsOf(out: bigint, best: bigint): number {
  if (out >= best) return 0;
  const num = (best - out) * 10_000n;
  return -Number((num + best - 1n) / best);
}

function hashOf(label: string): Hex {
  return keccak256(stringToHex(label));
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function token(value: unknown): "USDC" | "WETH" | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (/^usdc$/i.test(v) || (isAddress(v) && getAddress(v) === USDC)) return "USDC";
  if (/^w?eth$/i.test(v) || (isAddress(v) && getAddress(v) === WETH)) return "WETH";
  return null;
}

/** Quotes the buyer measures at the block, and the route each scene's seller sells. */
function quotes(amountRaw: bigint, scene: Scene) {
  const best = (amountRaw * WEI_PER_USDC) / 1_000_000n;
  const kyber = best - (best * 4n) / 10_000n;
  const openocean = best - (best * 9n) / 10_000n;
  const soldOut = scene === "good" ? best : scene === "partial" ? best - (best * 12n) / 10_000n : best - (best * 85n) / 10_000n;
  const sold =
    scene === "good"
      ? { vendor: "LI.FI", name: "LI.FI · Uniswap v3 0.05%" }
      : scene === "partial"
        ? { vendor: "KyberSwap", name: "KyberSwap · split route" }
        : { vendor: "Seller pool", name: "Thin pool the seller routes through" };
  return { best, kyber, openocean, soldOut, sold };
}

function promiseTypedData(c: { amountRaw: bigint; promisedOut: bigint; toleranceBps: number; routeHash: Hex; expiresAt: number }): TypedData {
  return {
    domain: { name: "DeSpellBestExecution", version: "1" },
    types: {
      BestExecutionPromise: [
        { name: "chainId", type: "uint256" },
        { name: "blockNumber", type: "uint256" },
        { name: "sellToken", type: "address" },
        { name: "buyToken", type: "address" },
        { name: "sellAmount", type: "uint256" },
        { name: "promisedOut", type: "uint256" },
        { name: "toleranceBps", type: "uint16" },
        { name: "routeHash", type: "bytes32" },
        { name: "expiresAt", type: "uint64" },
        { name: "seller", type: "address" },
      ],
    },
    primaryType: "BestExecutionPromise",
    message: {
      chainId: String(BASE.id),
      blockNumber: BLOCK,
      sellToken: USDC,
      buyToken: WETH,
      sellAmount: c.amountRaw.toString(),
      promisedOut: c.promisedOut.toString(),
      toleranceBps: c.toleranceBps,
      routeHash: c.routeHash,
      expiresAt: String(c.expiresAt),
      seller: STUB_ROUTER,
    },
  };
}

const asViem = toViemTypedData;

function sellerCommitment(args: Record<string, unknown>, now: number): ToolAnswer {
  if (token(args.sellToken) !== "USDC" || token(args.buyToken) !== "WETH" || Number(args.chainId ?? BASE.id) !== BASE.id) {
    return err("unsupported_pair", "This demo sells one route: USDC to WETH on Base.");
  }
  const amount = typeof args.amount === "string" || typeof args.amount === "number" ? String(args.amount).trim() : "";
  if (!/^\d+(\.\d{1,6})?$/.test(amount)) return err("amount_out_of_range", "The amount must be between 1 and 100 USDC.");
  const [whole, frac = ""] = amount.split(".");
  const amountRaw = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  if (amountRaw < 1_000_000n || amountRaw > 100_000_000n) return err("amount_out_of_range", "The amount must be between 1 and 100 USDC.");
  const scene: Scene = (SCENES as readonly string[]).includes(String(args.scene)) ? (args.scene as Scene) : "good";

  const q = quotes(amountRaw, scene);
  const id = `c_${randomId()}`;
  const routeHash = hashOf(`${id}:sold`);
  // A bad seller promises its route as the best one; an honest seller promises what it measured.
  const promisedOut = scene === "bad" ? q.best : q.soldOut;
  const toleranceBps = scene === "partial" ? 20 : 10;
  const expiresAt = Math.floor(now / 1000) + TTL_SECONDS;
  const promise = promiseTypedData({ amountRaw, promisedOut, toleranceBps, routeHash, expiresAt });
  const card: CommitmentCard = {
    kind: "seller_commitment",
    commitmentId: id,
    scene,
    chain: { ...BASE },
    sell: { ...usdc(amountRaw), address: USDC },
    buy: { token: "WETH", address: WETH, decimals: 18 },
    blockNumber: BLOCK,
    promisedOut: weth(promisedOut),
    toleranceBps,
    fee: { ...usdc(BigInt(FEE_RAW)), paidVia: "HSP" },
    expiresAt,
    route: { vendor: q.sold.vendor, name: q.sold.name, to: STUB_ROUTER, routeHash },
    sellerRanking: [{ vendor: q.sold.vendor, name: q.sold.name, out: weth(promisedOut), diffBps: 0 }],
    promise,
    promiseHash: hashTypedData(asViem(promise)),
    router: { address: STUB_ROUTER, signature: null, status: "simulated" },
    mode: MODE,
    badges: badges(),
    stub: true,
  };
  store.set(id, { id, scene, amountRaw, createdAt: now, card });
  return { ok: true, commitmentId: id, card, state: { c: stateToken("c", id) } };
}

/** The stand-ins' state tokens: not signed (they stay in this process), only shaped like the tools' (state.ts). */
const stateToken = (slot: string, id: string) => `stub1.${slot}.${id}`;
const slotOf = (args: Record<string, unknown>, slot: string): string | null => {
  const st = args.state as Record<string, unknown> | undefined;
  return st && typeof st[slot] === "string" ? (st[slot] as string) : null;
};

function lookup(args: Record<string, unknown>, now: number): Commitment | ToolAnswer {
  const id = typeof args.commitmentId === "string" ? args.commitmentId : "";
  const c = store.get(id);
  if (!c) return err("unknown_commitment", "There is no commitment with that id. Ask the seller for a new one.");
  const cTok = slotOf(args, "c");
  if (!cTok) return { ...err("state_missing", "The commitment's state is missing."), slot: "c" } as ToolAnswer;
  if (cTok !== stateToken("c", id)) return err("state_invalid", "The state is not this server's or belongs to another commitment.");
  if (c.card.expiresAt * 1000 <= now) return err("commitment_expired", "The commitment expired. Ask the seller for a new one.");
  return c;
}
const isAnswer = (v: Commitment | ToolAnswer): v is ToolAnswer => "ok" in v;

function hspPay(args: Record<string, unknown>, now: number): ToolAnswer {
  const c = lookup(args, now);
  if (isAnswer(c)) return c;
  if (!c.payment) {
    const flowId = `f_${randomId()}`;
    c.payment = { flowId, orderId: hashOf(`${c.id}:order`), polls: 0 };
    flows.set(flowId, c.id);
  }
  const card: PaymentCard = {
    kind: "hsp_payment",
    commitmentId: c.id,
    flowId: c.payment.flowId,
    orderId: c.payment.orderId,
    price: { usd: c.card.fee.formatted },
    payTo: STUB_ESCROW,
    settlement: { chainId: 0, network: "HSP QA simulated", token: USDC, decimals: 6 },
    router: c.card.router,
    stage: c.payment.confirmed ? "confirmed" : "created",
    steps: [
      { id: "order", state: "done" },
      { id: "prepare", state: "todo", needs: "payer" },
      { id: "sign", state: "todo", human: true, what: "Simulated payment authorization from your wallet (no value)" },
      { id: "finalize", state: "todo" },
      { id: "submit", state: "todo", human: true, what: "confirm the amount and recipient again" },
      { id: "confirm", state: "todo" },
    ],
    actions: { prepare: "hsp_prepare", finalize: "hsp_finalize", submit: "hsp_submit", status: "hsp_status" },
    mode: MODE,
    badges: badges(),
    stub: true,
  };
  return { ok: true, card, state: { p: stateToken("p", `${c.payment.flowId}.0`) } };
}

function paymentTypedData(c: Commitment, payer: Hex): TypedData {
  return {
    domain: { name: "DeSpell HSP simulation (no value)", version: "1" },
    types: {
      SimulatedHspPayment: [
        { name: "flowId", type: "string" },
        { name: "payer", type: "address" },
        { name: "payTo", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "promiseHash", type: "bytes32" },
      ],
    },
    primaryType: "SimulatedHspPayment",
    message: { flowId: c.payment!.flowId, payer, payTo: STUB_ESCROW, amount: FEE_RAW, promiseHash: c.card.promiseHash },
  };
}

/** Every card action names the commitment and the flow, and carries the commitment's and the payment's state. */
function flowOf(args: Record<string, unknown>, now: number): Commitment | ToolAnswer {
  const id = flows.get(typeof args.flowId === "string" ? args.flowId : "");
  if (!id || args.commitmentId !== id) return err("unknown_flow", "There is no payment with that id for this commitment.");
  const c = lookup({ commitmentId: id, state: args.state }, now);
  if (isAnswer(c)) return c;
  const pTok = slotOf(args, "p");
  if (!pTok) return { ...err("state_missing", "The payment's state is missing."), slot: "p" } as ToolAnswer;
  if (!pTok.startsWith(stateToken("p", `${c.payment?.flowId}.`))) return err("unknown_flow", "There is no payment with that id for this commitment.");
  return c;
}

async function cardAction(name: string, args: Record<string, unknown>, now: number): Promise<ToolAnswer> {
  const c = flowOf(args, now);
  if (isAnswer(c)) return c;
  const p = c.payment!;
  const pNext = () => ({ p: stateToken("p", `${p.flowId}.${++p.polls}`) });
  if (name === "hsp_prepare") {
    const payer = typeof args.payer === "string" && isAddress(args.payer) ? getAddress(args.payer) : null;
    if (!payer) return err("payer_invalid", "Connect a wallet to pay.");
    // The first prepare fixes the paying wallet.
    if (p.payer && p.payer !== payer) return err("payer_mismatch", "This payment was started from another wallet.");
    p.payer = payer;
    return {
      ok: true,
      payTo: STUB_ESCROW,
      payer,
      amount: usdc(BigInt(FEE_RAW)),
      amountRaw: FEE_RAW,
      quoteExpiresAt: Math.floor(now / 1000) + 300,
      typedData: paymentTypedData(c, payer),
      balanceSufficient: true,
      state: pNext(),
    } as unknown as ToolAnswer;
  }
  if (name === "hsp_finalize") {
    const sig = typeof args.signature === "string" && /^0x[0-9a-fA-F]{130}$/.test(args.signature) ? (args.signature as Hex) : null;
    if (!p.payer || !sig) return err("wrong_stage", "Prepare the payment first.");
    const ok = await verifyTypedData({ address: p.payer, ...asViem(paymentTypedData(c, p.payer)), signature: sig }).catch(() => false);
    if (!ok) return err("bad_signature", "The payment signature is not from the payer.");
    p.signature = sig;
    return { ok: true, confirm: { payTo: STUB_ESCROW, payer: p.payer, amountRaw: FEE_RAW }, state: pNext() } as unknown as ToolAnswer;
  }
  if (name === "hsp_submit") {
    const conf = args.confirmed as Record<string, unknown> | undefined;
    if (!p.signature || !conf || conf.payTo !== STUB_ESCROW || conf.payer !== p.payer || conf.amountRaw !== FEE_RAW) {
      return err("wrong_stage", "Confirm the amount and recipient first.");
    }
    p.submitted = true;
    return { ok: true, stage: "submitted", payment: { status: "payment-pending", attributionVerified: false, txHash: null }, registered: false, ready: false, state: pNext() } as unknown as ToolAnswer;
  }
  if (name === "hsp_status") {
    if (!p.submitted) return err("wrong_stage", "The payment was not submitted.");
    p.confirmed = true;
    return {
      ok: true,
      stage: "confirmed",
      payment: { status: "payment-safe", attributionVerified: true, txHash: ZERO_HASH },
      registered: true,
      ready: true,
      pendingLabel: null,
      state: pNext(),
    } as unknown as ToolAnswer;
  }
  return err("unknown_action", "Unknown payment step.");
}

function comparisonFor(c: Commitment): ComparisonCard {
  const q = quotes(c.amountRaw, c.scene);
  const soldHash = c.card.route.routeHash;
  const rows: ComparisonRow[] = [
    { label: "sold", sold: true, source: "sold", vendor: q.sold.vendor, name: q.sold.name, out: weth(q.soldOut), diffBps: 0, verdict: "best", routeHash: soldHash, gasUsed: 151_234, revert: null },
    { label: "seller_lifi", source: "seller", vendor: "LI.FI", name: "LI.FI · Uniswap v3 0.05%", out: weth(q.best), diffBps: 0, verdict: "best", routeHash: hashOf(`${c.id}:lifi`), gasUsed: 148_902, revert: null },
    { label: "buyer_kyberswap", source: "buyer", vendor: "KyberSwap", name: "KyberSwap · split route", out: weth(q.kyber), diffBps: 0, verdict: "best", routeHash: hashOf(`${c.id}:kyber`), gasUsed: 182_011, revert: null },
    { label: "buyer_openocean", source: "buyer", vendor: "OpenOcean", name: "OpenOcean · Aerodrome", out: weth(q.openocean), diffBps: 0, verdict: "best", routeHash: hashOf(`${c.id}:oo`), gasUsed: 166_420, revert: null },
  ];
  // The good seller sold the LI.FI route itself: its other LI.FI route is the best one but carries its own hash.
  const best = rows.slice(1).reduce((a, b) => (BigInt(b.out!.raw) > BigInt(a.out!.raw) ? b : a));
  const bestOut = BigInt(best.out!.raw);
  for (const r of rows) {
    const d = diffBpsOf(BigInt(r.out!.raw), bestOut);
    r.diffBps = d;
    r.verdict = d === 0 ? "best" : -d <= c.card.toleranceBps ? "within_tolerance" : "worse";
  }
  const soldRow = rows[0];
  const noiseBand = soldRow.diffBps! < 0 && soldRow.diffBps! >= -2;
  const shortBps = diffBpsOf(q.soldOut, BigInt(c.card.promisedOut.raw));
  const kept = shortBps >= -2;
  return {
    kind: "same_block_comparison",
    commitmentId: c.id,
    chain: { ...BASE },
    blockNumber: BLOCK,
    basis: "WETH received at block N, eth_simulateV1, approve + swap per route",
    toleranceBps: c.card.toleranceBps,
    rows,
    best: { label: best.label, routeHash: best.routeHash, out: best.out! },
    promise: { promised: c.card.promisedOut, measured: weth(q.soldOut), shortBps, kept, noiseBand: kept && shortBps < 0 },
    sold: { verdict: noiseBand ? "best" : soldRow.verdict, rawVerdict: soldRow.verdict, diffBps: soldRow.diffBps, sellerDiffBps: soldRow.diffBps, judgedDiffBps: soldRow.diffBps, freshAllowance: false, noiseBand },
    tca: {
      message: { chainId: String(BASE.id), blockNumber: BLOCK, routeHash: soldHash, bestRouteHash: best.routeHash, routeOut: soldRow.out!.raw, bestOut: bestOut.toString(), diffBps: soldRow.diffBps! },
      structHash: hashOf(`${c.id}:tca`),
    },
    vendorFailures: [],
    mode: MODE,
    badges: badges(),
    stub: true,
  };
}

function verifyBest(args: Record<string, unknown>, now: number): ToolAnswer {
  const c = lookup(args, now);
  if (isAnswer(c)) return c;
  c.comparison ??= comparisonFor(c);
  return { ok: true, card: c.comparison, state: { k: stateToken("k", c.id) } };
}

export function shareFor(kind: VerdictKind, diffBps: number | null): number {
  if (kind === "buy") return 10_000;
  if (kind === "refund" || diffBps === null) return 0;
  return Math.min(9_999, Math.max(1, Math.trunc(10_000 + diffBps * 200)));
}

export const VERDICT_TYPES = {
  Verdict: [
    { name: "orderId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "promiseHash", type: "bytes32" },
    { name: "settlementChainId", type: "uint256" },
    { name: "escrow", type: "address" },
    { name: "kind", type: "uint8" },
    { name: "sellerShareBps", type: "uint16" },
    { name: "tca", type: "TcaRecord" },
  ],
  TcaRecord: [
    { name: "chainId", type: "uint256" },
    { name: "blockNumber", type: "uint256" },
    { name: "routeHash", type: "bytes32" },
    { name: "bestRouteHash", type: "bytes32" },
    { name: "routeOut", type: "uint256" },
    { name: "bestOut", type: "uint256" },
    { name: "diffBps", type: "int32" },
  ],
} as const;

export const KIND_CODE: Record<VerdictKind, number> = { buy: 0, partial: 1, refund: 2 };

function verdict(args: Record<string, unknown>, now: number): ToolAnswer {
  const c = lookup(args, now);
  if (isAnswer(c)) return c;
  if (!slotOf(args, "p")) return { ...err("state_missing", "Pay the route fee on the payment card first."), slot: "p" } as ToolAnswer;
  if (!c.payment?.payer || !c.payment.signature) return err("payment_missing", "Pay the route fee on the payment card first.");
  if (!c.payment.confirmed) return err("payment_not_confirmed", "The payment is not confirmed yet.");
  c.comparison ??= comparisonFor(c);
  const cmp = c.comparison;
  const kind: VerdictKind = !cmp.promise.kept ? "refund" : cmp.sold.verdict === "best" ? "buy" : cmp.sold.verdict === "within_tolerance" ? "partial" : "refund";
  const share = shareFor(kind, cmp.sold.diffBps);
  const fee = BigInt(FEE_RAW);
  const sellerRaw = (fee * BigInt(share)) / 10_000n;
  const typedData: TypedData = {
    domain: { name: "DeSpellBestExecution", version: "1" },
    types: VERDICT_TYPES as unknown as TypedData["types"],
    primaryType: "Verdict",
    message: {
      orderId: c.payment.orderId,
      buyer: c.payment.payer,
      promiseHash: c.card.promiseHash,
      settlementChainId: "0",
      escrow: STUB_ESCROW,
      kind: KIND_CODE[kind],
      sellerShareBps: share,
      tca: cmp.tca.message,
    },
  };
  const reason =
    kind === "buy"
      ? `Sold route gave the best output at block ${BLOCK}.`
      : kind === "partial"
        ? `Sold route gave ${-cmp.sold.diffBps!} bps less than the best at block ${BLOCK}, inside the ${cmp.toleranceBps} bps tolerance.`
        : `Sold route gave ${-cmp.sold.diffBps!} bps less than the best at block ${BLOCK}, outside the ${cmp.toleranceBps} bps tolerance.`;
  const card: VerdictCard = {
    kind: "verdict",
    commitmentId: c.id,
    verdict: kind,
    sellerShareBps: share,
    seller: usdc(sellerRaw),
    buyer: usdc(fee - sellerRaw),
    reason,
    promiseKept: cmp.promise.kept,
    why: {
      promise: cmp.promise.kept ? `The sold route gave what was promised at block ${BLOCK}.` : `The sold route gave ${-cmp.promise.shortBps!} bps less than promised at block ${BLOCK}: the promise was broken.`,
      bestExecution: reason,
    },
    comparison: cmp,
    signer: c.payment.payer,
    typedData,
    digest: hashTypedData(asViem(typedData)),
    mode: MODE,
    badges: badges(),
    stub: true,
  };
  c.verdict = card;
  return { ok: true, card, state: { k: stateToken("k", c.id), v: stateToken("v", c.id) } };
}

async function settleAndRecord(args: Record<string, unknown>, now: number): Promise<ToolAnswer> {
  const c = lookup(args, now);
  if (isAnswer(c)) return c;
  if (!c.verdict) return err("verdict_missing", "Ask for the verdict first.");
  if (slotOf(args, "v") !== stateToken("v", c.id)) return { ...err("state_missing", "The verdict's state is missing."), slot: "v" } as ToolAnswer;
  const sig = typeof args.verdictSig === "string" && /^0x[0-9a-fA-F]{130}$/.test(args.verdictSig) ? (args.verdictSig as Hex) : null;
  if (!sig) return err("bad_signature", "Sign the verdict on its card first.");
  const signer = await recoverTypedDataAddress({ ...asViem(c.verdict.typedData), signature: sig }).catch(() => null);
  if (!signer || getAddress(signer) !== getAddress(c.verdict.signer)) return err("bad_signature", "The verdict signature is not from the payer.");
  const card: SettleCard = {
    kind: "settle_and_record",
    commitmentId: c.id,
    signer: { address: getAddress(signer), verified: true },
    settle: { chain: { id: 0, name: "HSP QA settlement" }, escrow: null, status: "simulated", tx: null },
    record: { chain: { id: 177, name: "HashKey Chain" }, escrow: null, status: "not_deployed", settlementNetwork: "HSP QA simulated", settlementTx: ZERO_HASH, tx: null },
    mode: MODE,
    badges: badges(),
    stub: true,
  };
  return { ok: true, card };
}

function swapCard(args: Record<string, unknown>, now: number): ToolAnswer {
  const c = lookup(args, now);
  if (isAnswer(c)) return c;
  const account = typeof args.account === "string" && isAddress(args.account) ? getAddress(args.account) : null;
  if (!account) return err("account_invalid", "Connect a wallet to get the swap card.");
  c.comparison ??= comparisonFor(c);
  const bought = c.verdict?.verdict === "buy";
  const row = bought ? c.comparison.rows[0] : c.comparison.rows.find((r) => r.label === c.comparison!.best.label)!;
  const card: SwapCardValues = {
    kind: "swap_card",
    commitmentId: c.id,
    chain: { ...BASE },
    account,
    which: bought ? "bought" : "best_found",
    route: { vendor: row.vendor, name: row.name },
    sends: usdc(c.amountRaw),
    receives: row.out!,
    minReceives: null,
    builtAt: Math.floor(now / 1000),
    steps: [
      { kind: "approve", tx: { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [STUB_ROUTER, c.amountRaw] }), value: "0" }, spender: STUB_ROUTER, amount: c.amountRaw.toString() },
      { kind: "swap", tx: { to: STUB_ROUTER, data: "0x", value: "0" } },
    ],
    simulation: { status: "failed", block: BLOCK, reason: { untrusted_text: "stub tool: nothing was simulated" } },
    mode: MODE,
    badges: badges(),
    stub: true,
  };
  return { ok: true, card };
}

/** Same call shape as the real runner's runHskTool(name, args). */
export async function runStubTool(name: string, args: Record<string, unknown>, now: number = Date.now()): Promise<ToolAnswer> {
  switch (name) {
    case "seller_commitment":
      return sellerCommitment(args, now);
    case "hsp_pay":
      return hspPay(args, now);
    case "verify_best_execution":
      return verifyBest(args, now);
    case "verdict":
      return verdict(args, now);
    case "settle_and_record":
      return settleAndRecord(args, now);
    case "swap_card":
      return swapCard(args, now);
    case "hsp_prepare":
    case "hsp_finalize":
    case "hsp_submit":
    case "hsp_status":
      return cardAction(name, args, now);
    default:
      return err("unknown_tool", "Unknown tool.");
  }
}
