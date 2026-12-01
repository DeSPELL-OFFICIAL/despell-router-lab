/*
  The proof page's list (proof.json) and the rules that judge each line.

  A line in proof.json is only a kind, a chain and a transaction hash. What the
  page says about it (amounts, verdict, difference) comes from the receipt read
  from that chain, and a receipt that does not show what the line claims is
  shown as "does not match", never as a success.

  To add a line: append { kind, chainId, tx, run? } to `rows` (an hsp_payment
  also takes `flowId`, and must name its `run`: the page's statement about real
  orders names them by it; a settle also takes the `verdict` it should show). Set
  `settlement` once its escrow is deployed (outside Ethereum Sepolia the server
  also needs HSK_SETTLEMENT_RPC_URL). A "none yet" line disappears by
  itself when a row of its kind is listed.
*/
import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH, HSK_CHAIN_ID, VENDOR_CONTRACTS, chainName } from "@despell-lab/hsk";
import { decodeEventLog, formatUnits, getAddress, isAddressEqual, parseAbi, type Address, type Hex } from "viem";
import recorded from "./proof.json";

export const SCHEMA = "despell-hsk-proof/1";

export const ROW_KINDS = ["deploy", "record", "escrow", "hsp_payment", "register", "settle", "approve", "swap"] as const;
export type RowKind = (typeof ROW_KINDS)[number];

export const VERDICTS = ["buy", "partial", "refund"] as const;
export type VerdictName = (typeof VERDICTS)[number];

export type ProofRow = {
  kind: RowKind;
  chainId: number;
  tx: Hex;
  /** Lines of one demo run share a name. */
  run?: string;
  /** hsp_payment: HSP's flow id. */
  flowId?: string;
  /** settle: the verdict the Settled event must show. */
  verdict?: VerdictName;
};

export type ProofFile = {
  record: { chainId: number; address: Address };
  /** Our demo wallet: an approval or swap line from any other does not match. */
  wallet: Address;
  settlement: { chainId: number; address: Address; token: { address: Address; symbol: string; decimals: number } } | null;
  rows: ProofRow[];
};

const HASH = /^0x[0-9a-f]{64}$/u;

function address(value: unknown, what: string): Address {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/u.test(value)) throw new Error(`hsk proof: ${what} is not an address`);
  return getAddress(value);
}

/** Checks every field, so a bad line fails the build instead of showing a wrong page. */
export function parseProof(raw: unknown): ProofFile {
  const p = raw as { schema?: unknown; record?: Record<string, unknown>; wallet?: unknown; settlement?: Record<string, unknown> | null; rows?: unknown } | null;
  if (!p || p.schema !== SCHEMA) throw new Error(`hsk proof: expected schema ${SCHEMA}`);
  if (!p.record || p.record.chainId !== HSK_CHAIN_ID) throw new Error("hsk proof: bad record contract");
  const record = { chainId: HSK_CHAIN_ID, address: address(p.record.address, "record contract") };

  let settlement: ProofFile["settlement"] = null;
  if (p.settlement) {
    const t = p.settlement.token as Record<string, unknown> | undefined;
    if (!Number.isSafeInteger(p.settlement.chainId) || !t || typeof t.symbol !== "string" || !Number.isSafeInteger(t.decimals)) throw new Error("hsk proof: bad settlement");
    settlement = {
      chainId: p.settlement.chainId as number,
      address: address(p.settlement.address, "settlement escrow"),
      token: { address: address(t.address, "settlement token"), symbol: t.symbol, decimals: t.decimals as number },
    };
  }

  if (!Array.isArray(p.rows)) throw new Error("hsk proof: no rows");
  const seen = new Set<string>();
  for (const row of p.rows as ProofRow[]) {
    const at = `${row.kind} ${row.tx}`;
    if (!ROW_KINDS.includes(row.kind)) throw new Error(`hsk proof: unknown kind in ${at}`);
    if (typeof row.tx !== "string" || !HASH.test(row.tx)) throw new Error(`hsk proof: bad hash in ${at}`);
    const key = `${row.chainId}:${row.tx}:${row.kind}`;
    if (seen.has(key)) throw new Error(`hsk proof: listed twice: ${at}`);
    seen.add(key);
    const wants = SETTLEMENT_KINDS.has(row.kind) ? settlement?.chainId : row.kind === "approve" || row.kind === "swap" ? BASE_CHAIN_ID : HSK_CHAIN_ID;
    if (row.chainId !== wants) throw new Error(`hsk proof: wrong chain in ${at}`);
    if (row.kind === "settle" && !VERDICTS.includes(row.verdict as VerdictName)) throw new Error(`hsk proof: settle without a verdict: ${at}`);
    if (row.kind === "hsp_payment" && !row.flowId) throw new Error(`hsk proof: payment without a flow id: ${at}`);
    if (row.kind === "hsp_payment" && !row.run) throw new Error(`hsk proof: payment without a run name: ${at}`);
  }
  return { record, wallet: address(p.wallet, "wallet"), settlement, rows: p.rows as ProofRow[] };
}

const SETTLEMENT_KINDS: ReadonlySet<RowKind> = new Set(["escrow", "hsp_payment", "register", "settle"]);

export const proof: ProofFile = parseProof(recorded);

/** The runs that were really paid through HSP, by name: what their amounts, times and splits are is on their own lines. */
export function liveOrders(file: ProofFile): string[] {
  return [...new Set(file.rows.flatMap((r) => (r.kind === "hsp_payment" && r.run ? [r.run] : [])))];
}

// ------------------------------------------------------------------ sections

/** One thing the entry should be able to show. `row` null means none yet, with the reason. */
export type Slot = { label: string; row: ProofRow } | { label: string; row: null; reason: string };

export type Section = { id: "hashkey" | "hsp" | "base"; title: string; slots: Slot[] };

const LABEL: Record<RowKind, string> = {
  deploy: "Contract deployed",
  record: "Verdict and TCA recorded",
  escrow: "Settlement escrow deployed",
  hsp_payment: "HSP payment",
  register: "Payment registered in the escrow",
  settle: "Settled",
  approve: "USDC approval",
  swap: "Swap",
};

const SETTLE_LABEL: Record<VerdictName, string> = {
  buy: "Settled: buy (the seller is paid)",
  partial: "Settled: partial (the fee is split)",
  refund: "Settled: refund (the buyer is paid back)",
};

export function rowLabel(row: ProofRow): string {
  // The chain shows tokens reaching the escrow, from anyone. That HSP sent them is our statement, made on the line.
  if (row.kind === "hsp_payment") return "Escrow deposit";
  return row.kind === "settle" && row.verdict ? SETTLE_LABEL[row.verdict] : LABEL[row.kind];
}

const HSP_SIMULATED = "HSP is simulated in this deployment, and every card says so.";

/** `hspLive`: this deployment pays through HSP's QA environment; otherwise its payments are simulated. */
export function sections(file: ProofFile, hspLive: boolean): Section[] {
  const of = (kind: RowKind, verdict?: VerdictName): Slot[] =>
    file.rows.filter((r) => r.kind === kind && (!verdict || r.verdict === verdict)).map((row) => ({ label: rowLabel(row), row }));
  const or = (slots: Slot[], label: string, reason: string): Slot[] => (slots.length ? slots : [{ label, row: null, reason }]);
  const settled = (v: VerdictName) => or(of("settle", v), SETTLE_LABEL[v], file.settlement ? "No settlement with this verdict is listed yet." : "Needs the settlement escrow first.");
  return [
    {
      id: "hashkey",
      title: "HashKey Chain (177)",
      slots: [
        ...or(of("deploy"), LABEL.deploy, "Not deployed."),
        ...or(of("record"), LABEL.record, "No record is listed yet. The buyer sends it from their own wallet after signing a verdict."),
      ],
    },
    {
      id: "hsp",
      title: "HSP payment and settlement",
      slots: [
        ...or(of("hsp_payment"), LABEL.hsp_payment, hspLive ? "No HSP payment is listed yet." : HSP_SIMULATED),
        ...or(of("escrow"), LABEL.escrow, "Its deployment is not listed yet."),
        ...or(of("register"), LABEL.register, file.settlement ? "No registration is listed yet." : "Needs an HSP payment and the settlement escrow first."),
        ...VERDICTS.flatMap(settled),
      ],
    },
    {
      id: "base",
      title: "Base (8453)",
      slots: [
        // In the order listed, so a run's approval and swap stay together.
        ...file.rows.filter((r) => r.kind === "approve" || r.kind === "swap").map((row) => ({ label: rowLabel(row), row })),
        ...(of("swap").length ? [] : or([], LABEL.swap, "No swap is listed yet.")),
      ],
    },
  ];
}

// ------------------------------------------------------------------ explorers

/** The test networks among them: their tokens are worth nothing. */
const TESTNETS: ReadonlySet<number> = new Set([11155111]);
export const isTestnet = (chainId: number): boolean => TESTNETS.has(chainId);

const EXPLORERS: Readonly<Record<number, string>> = {
  [BASE_CHAIN_ID]: "https://base.blockscout.com",
  [HSK_CHAIN_ID]: "https://hsk.blockscout.com",
  11155111: "https://sepolia.etherscan.io",
};

/** Null for a chain this page does not know, never a guessed link. */
export function explorerUrl(chainId: number, what: "tx" | "address", value: string): string | null {
  const base = EXPLORERS[chainId];
  return base ? `${base}/${what}/${value}` : null;
}

// ------------------------------------------------------------------ judging a receipt

export type Receipt = {
  status: Hex;
  blockNumber: Hex;
  transactionHash: Hex;
  from: Address;
  to: Address | null;
  contractAddress: Address | null;
  logs: { address: Address; topics: Hex[]; data: Hex }[];
};

export type Judged = { state: "success"; what: string } | { state: "failed" | "mismatch" | "not_read"; what: string };

export const EVENTS = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event Registered(bytes32 indexed orderId, address indexed buyer, address indexed seller, uint256 amount, bytes32 promiseHash, uint64 deadline)",
  "event Deposited(bytes32 indexed orderId, address indexed buyer, address indexed seller, uint256 amount, bytes32 promiseHash, uint64 deadline)",
  "event Settled(bytes32 indexed orderId, address indexed buyer, address indexed seller, uint8 kind, uint16 sellerShareBps, uint256 sellerAmount, uint256 buyerAmount)",
  "event Recorded(bytes32 indexed orderId, address indexed buyer, uint8 kind, uint16 sellerShareBps, bytes32 promiseHash, uint256 settlementChainId, address escrow, string settlementNetwork, bytes32 settlementTx)",
  "event TcaRecorded(bytes32 indexed orderId, address indexed buyer, uint256 chainId, uint256 blockNumber, bytes32 routeHash, bytes32 bestRouteHash, uint256 routeOut, uint256 bestOut, int32 diffBps, bytes32 tcaHash)",
]);

type Decoded = ReturnType<typeof decodeEventLog<typeof EVENTS>>;

function decodeFrom(receipt: Receipt, emitter: Address): Decoded[] {
  const out: Decoded[] = [];
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, emitter)) continue;
    try {
      out.push(decodeEventLog({ abi: EVENTS, data: log.data, topics: log.topics as [Hex, ...Hex[]] }));
    } catch {
      // Another event of the same contract.
    }
  }
  return out;
}

type EventArgs = { [E in Decoded as E["eventName"]]: E["args"] };

/** The one event of this name, or null when there is none or more than one. */
function only<N extends keyof EventArgs>(events: Decoded[], name: N): EventArgs[N] | null {
  const found = events.filter((e) => e.eventName === name);
  return found.length === 1 ? (found[0].args as EventArgs[N]) : null;
}

/** Token units, cut (not rounded up) to a readable length. */
export function units(raw: bigint, decimals: number, places = 6): string {
  const [whole, frac = ""] = formatUnits(raw, decimals).split(".");
  const cut = frac.slice(0, places).replace(/0+$/u, "");
  return cut ? `${whole}.${cut}` : whole;
}

function vendorOf(target: Address | null): string | null {
  if (!target) return null;
  for (const [vendor, list] of Object.entries(VENDOR_CONTRACTS[BASE_CHAIN_ID] ?? {})) {
    if (list.some((a) => isAddressEqual(a, target))) return vendor;
  }
  return null;
}

/** What left `who` minus what came back, from the token's Transfer events. */
function netOut(receipt: Receipt, token: Address, who: Address): bigint {
  let net = 0n;
  for (const e of decodeFrom(receipt, token)) {
    if (e.eventName !== "Transfer") continue;
    if (isAddressEqual(e.args.from, who)) net += e.args.value;
    if (isAddressEqual(e.args.to, who)) net -= e.args.value;
  }
  return net;
}

const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const percent = (bps: number) => `${bps / 100}%`;

export function judge(file: ProofFile, row: ProofRow, receipt: Receipt): Judged {
  const no = (what: string): Judged => ({ state: "mismatch", what });
  const yes = (what: string): Judged => ({ state: "success", what });
  if (receipt.transactionHash.toLowerCase() !== row.tx) return no("The node answered with another transaction.");
  if (receipt.status === "0x0") return { state: "failed", what: "The transaction reverted." };
  if (receipt.status !== "0x1") return { state: "not_read", what: "The receipt does not say whether it succeeded." };
  if ((row.kind === "approve" || row.kind === "swap") && !isAddressEqual(receipt.from, file.wallet)) return no("It was not sent from our demo wallet.");

  switch (row.kind) {
    case "deploy":
    case "escrow": {
      const want = row.kind === "deploy" ? file.record.address : file.settlement?.address;
      if (!want || !receipt.contractAddress || !isAddressEqual(receipt.contractAddress, want)) return no("It did not create the contract named on this page.");
      return yes(`Created ${shortHash(want)}`);
    }
    case "approve": {
      if (!receipt.to || !isAddressEqual(receipt.to, BASE_USDC.address)) return no("It is not a call to Base USDC.");
      const a = only(decodeFrom(receipt, BASE_USDC.address), "Approval");
      const vendor = a ? vendorOf(a.spender) : null;
      if (!a || !isAddressEqual(a.owner, receipt.from) || !vendor || a.value === 0n) return no("It does not approve one of the routers the demo may use.");
      return yes(`${units(a.value, BASE_USDC.decimals)} USDC for ${vendor}`);
    }
    case "swap": {
      const vendor = vendorOf(receipt.to);
      if (!vendor) return no("It does not call one of the routers the demo may use.");
      const sent = netOut(receipt, BASE_USDC.address, receipt.from);
      const got = -netOut(receipt, BASE_WETH.address, receipt.from);
      if (sent <= 0n || got <= 0n) return no("USDC did not leave the sender for WETH.");
      return yes(`${units(sent, BASE_USDC.decimals)} USDC → ${units(got, BASE_WETH.decimals, 9)} WETH on ${vendor}`);
    }
    case "record": {
      const events = decodeFrom(receipt, file.record.address);
      const r = only(events, "Recorded");
      const t = only(events, "TcaRecorded");
      const verdict = r ? VERDICTS[r.kind] : undefined;
      if (!r || !t || !verdict || r.orderId !== t.orderId || !isAddressEqual(r.buyer, t.buyer)) return no("It did not write one verdict with its TCA to the contract.");
      if (t.chainId !== BigInt(BASE_CHAIN_ID)) return no("Its comparison was not made on Base.");
      // The settlement reference is the sender's word: the buyer's signature does not cover it (the contract says so).
      const ref = /^0x0{64}$/u.test(r.settlementTx) ? "no settlement transaction" : `names settlement ${shortHash(r.settlementTx)}`;
      const paid = `${ref}, network “${cut(r.settlementNetwork, 60)}”`;
      return yes(`${cap(verdict)} · seller keeps ${percent(r.sellerShareBps)} · ${t.diffBps} bps against the best route at Base block ${t.blockNumber}, as recorded by the buyer · ${paid}`);
    }
    case "hsp_payment": {
      const s = file.settlement;
      if (!s) return no("No settlement escrow is named on this page.");
      const paid = -netOut(receipt, s.token.address, s.address);
      if (paid <= 0n) return no("It did not pay the settlement escrow.");
      if (decodeFrom(receipt, s.address).some((e) => e.eventName === "Deposited")) return no("It is a direct deposit, not an HSP payment.");
      return yes(`${units(paid, s.token.decimals)} ${s.token.symbol} into the escrow`);
    }
    case "register": {
      const s = file.settlement;
      const r = s ? only(decodeFrom(receipt, s.address), "Registered") : null;
      if (!s || !r) return no("It did not register one payment in the escrow.");
      return yes(`${units(r.amount, s.token.decimals)} ${s.token.symbol} · order ${shortHash(r.orderId)}`);
    }
    case "settle": {
      const s = file.settlement;
      const e = s ? only(decodeFrom(receipt, s.address), "Settled") : null;
      if (!s || !e || VERDICTS[e.kind] !== row.verdict) return no("It did not settle one order by that verdict.");
      return yes(`Seller ${units(e.sellerAmount, s.token.decimals)}, buyer ${units(e.buyerAmount, s.token.decimals)} ${s.token.symbol} · order ${shortHash(e.orderId)}`);
    }
  }
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export { chainName };
