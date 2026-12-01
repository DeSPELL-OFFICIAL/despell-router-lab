import { checkReasked, checkSettled, checkSettleTx } from "./checks";
import type { Hex, PaymentCard, SettleCard, TxRequest, VerdictCard } from "./types";

/*
  Sending the settlement and the record, and asking the tools for what follows,
  with the wallet, the chain and the server passed in, so every path can be
  tested.

  A transaction is sent once. A person can speed it up or cancel it in their
  wallet: then another one is mined in its place, and only what was mined
  counts. The same call under a new hash is that hash; anything else means the
  call never happened.
*/

/** Who sent it with which nonce, and the block it was sent after: what finds the transaction mined in its place. */
export type Slot = { from: Hex; nonce: number; since: bigint };

export type TxSend =
  | { kind: "idle" }
  | { kind: "sending"; hash?: Hex; slot?: Slot | null }
  /** Sent, its receipt not read in time: only its receipt is read again. */
  | { kind: "unconfirmed"; hash: Hex; slot: Slot | null; message: string }
  | { kind: "done"; hash: Hex }
  /** Nothing of it counts: it can be sent again, after another simulation. */
  | { kind: "error"; hash?: Hex; message: string };

export type WalletTx = { account: Hex; chainId: number; to: Hex; data: Hex; value: bigint };
export type Mined = { hash: Hex; status: "success" | "reverted" };
export type SendIo = {
  get: () => TxSend;
  set: (s: TxSend) => void;
  /** eth_call of exactly this call from the person's wallet; false when it fails (the card shows why). */
  simulate: () => Promise<boolean>;
  /** The block now. Throws when it cannot be read. */
  block: () => Promise<bigint>;
  /** The slot of a transaction just sent. Throws while the node does not know it. */
  slot: (hash: Hex, since: bigint) => Promise<Slot>;
  sleep: (ms: number) => Promise<void>;
  /** The wallet, handed exactly this: the card adds and changes nothing. */
  send: (tx: WalletTx) => Promise<Hex>;
  /** The receipt of `hash`, or of the transaction mined in its place. Throws when none came in time. */
  wait: (hash: Hex, ms: number, slot: Slot | null) => Promise<Mined>;
  /** A mined transaction's own call. */
  transaction: (hash: Hex) => Promise<{ to: Hex | null; data: Hex; value: bigint }>;
  /** It is mined and succeeded, under this hash. */
  done: (hash: Hex) => void;
};
export type SendTarget = {
  tx: TxRequest;
  /** The network the card checked the call for; null where this page cannot send on it. */
  chainId: number | null;
  account: Hex | undefined;
  noun: string;
  /** The card's own check of this call passed. */
  checkOk: boolean;
};

export const WAIT_MS = 120_000;
export const RECHECK_MS = 20_000;
/** A node may know a transaction only a little after the wallet sent it. */
export const SLOT_TRIES = 5;
export const SLOT_MS = 1_000;

/** The target of a send: only a network this page has (`known`). */
export function sendTarget(tx: TxRequest, chainId: number, known: readonly number[], account: Hex | undefined, noun: string, checkOk: boolean): SendTarget {
  return { tx, chainId: known.includes(chainId) ? chainId : null, account, noun, checkOk };
}

const lower = (v: unknown) => String(v ?? "").toLowerCase();
const declined = (e: unknown) => e instanceof Error && /reject|denied|cancel/i.test(e.message);

/** Sends it once: never while one is sent and not known to have failed. */
export async function sendTx(io: SendIo, t: SendTarget): Promise<void> {
  const now = io.get().kind;
  if (!t.checkOk || !t.account || t.chainId === null || (now !== "idle" && now !== "error")) return;
  io.set({ kind: "sending" });
  let hash: Hex;
  let since: bigint | null = null;
  try {
    if (!(await io.simulate())) return io.set({ kind: "error", message: `The ${t.noun} no longer passes its simulation. Nothing was sent.` });
    since = await io.block().catch(() => null);
    hash = await io.send({ account: t.account, chainId: t.chainId, to: t.tx.to, data: t.tx.data, value: 0n });
  } catch (e) {
    return io.set({ kind: "error", message: declined(e) ? "Declined in your wallet. Nothing was sent." : e instanceof Error ? e.message.split("\n")[0]! : "The wallet did not send it." });
  }
  io.set({ kind: "sending", hash });
  const slot = await slotOf(io, hash, since);
  return readMined(
    io,
    t,
    hash,
    slot,
    WAIT_MS,
    "Sent, not confirmed yet. Check its receipt again; do not send it twice. If you sped up or cancelled it in your wallet, look there too.",
  );
}

/** Reads the receipt again. Sends nothing. */
export async function readReceiptAgain(io: SendIo, t: SendTarget): Promise<void> {
  const s = io.get();
  if (s.kind !== "unconfirmed") return;
  io.set({ kind: "sending", hash: s.hash, slot: s.slot });
  return readMined(io, t, s.hash, s.slot, RECHECK_MS, "Still not confirmed. Check again in a moment. If you sped up or cancelled it in your wallet, look there too.");
}

async function slotOf(io: SendIo, hash: Hex, since: bigint | null): Promise<Slot | null> {
  if (since === null) return null;
  for (let i = 0; i < SLOT_TRIES; i++) {
    if (i > 0) await io.sleep(SLOT_MS);
    const slot = await io.slot(hash, since).catch(() => null);
    if (slot) return slot;
  }
  return null;
}

async function readMined(io: SendIo, t: SendTarget, hash: Hex, slot: Slot | null, ms: number, late: string): Promise<void> {
  let mined: Mined;
  try {
    mined = await io.wait(hash, ms, slot);
    if (lower(mined.hash) !== lower(hash)) {
      const other = await io.transaction(mined.hash);
      const same = lower(other.to) === lower(t.tx.to) && lower(other.data) === lower(t.tx.data) && other.value === 0n;
      if (!same) return io.set({ kind: "error", message: `Another transaction from your wallet took its place, so the ${t.noun} was not sent. You can send it again.` });
    }
  } catch {
    // Not seen in time, or what took its place could not be read: nothing is said of it, and nothing is sent.
    return io.set({ kind: "unconfirmed", hash, slot, message: late });
  }
  if (mined.status !== "success") return io.set({ kind: "error", hash: mined.hash, message: `The ${t.noun} transaction reverted.` });
  io.set({ kind: "done", hash: mined.hash });
  io.done(mined.hash);
}

// ---------------------------------------------------------------- asking the tools again

export type Ask = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** What a card shows for each state of the settlement and the record. */
export const SETTLE_TEXT: Record<string, string> = {
  ready: "Ready to send from your wallet",
  simulated: "HSP is simulated in this deployment, so no fee moved",
  not_deployed: "Contract not deployed yet",
  waiting_settlement: "Waits for the settlement transaction",
  unknown: "Could not be read just now",
};

/** The settlement's button: only for a verified signature, a ready settlement, and the call that came with it. */
export function canSettle(card: SettleCard, cardOk: boolean): boolean {
  return cardOk && card.settle.status === "ready" && card.settle.tx !== null;
}

/** The record for a mined settlement, or why it is not ready. `next` is only ever this sale's, and this settlement's. */
export async function askForRecord(
  ask: Ask,
  first: SettleCard,
  verdict: VerdictCard | undefined,
  payment: PaymentCard | undefined,
  account: string | undefined,
  settlementTx: Hex,
): Promise<{ record: SettleCard["record"] | null; message: string | null }> {
  // The signature that was settled: the one in the settlement's own calldata.
  const { signature } = checkSettleTx(first, verdict, payment, account);
  try {
    const answer = await ask({ commitmentId: first.commitmentId, verdictSig: signature, settlementTx });
    const next = answer.card as SettleCard | undefined;
    const check = checkSettled(first, next, settlementTx);
    if (!check.ok || !next) return { record: null, message: check.problems.join(" ") };
    if (next.record.status === "ready") return { record: next.record, message: null };
    return { record: next.record, message: next.record.reason ?? `${SETTLE_TEXT[next.record.status] ?? "The record is not ready yet"}.` };
  } catch (e) {
    return { record: null, message: (e as Error).message };
  }
}

/** Only where the settlement network could not be read, and nothing was settled from this card. */
export function canAskAgain(card: SettleCard, verdictSig: Hex | null | undefined, settled: boolean): boolean {
  return card.settle.status === "unknown" && Boolean(verdictSig) && !settled;
}

/** The same call as the chat's first, with the same signature: the tools check both the signature and the state again. */
export async function askSettlementAgain(
  ask: Ask,
  first: SettleCard,
  verdict: VerdictCard | undefined,
  payment: PaymentCard | undefined,
  account: string | undefined,
  verdictSig: Hex,
): Promise<{ card: SettleCard | null; message: string | null }> {
  try {
    const answer = await ask({ commitmentId: first.commitmentId, verdictSig });
    const next = answer.card as SettleCard | undefined;
    const check = checkReasked(first, next, verdict, payment, account);
    if (!check.ok || !next) return { card: null, message: check.problems.join(" ") };
    return { card: next, message: next.settle.status === "unknown" ? "Still could not be read. Check again in a moment." : null };
  } catch (e) {
    return { card: null, message: (e as Error).message };
  }
}
