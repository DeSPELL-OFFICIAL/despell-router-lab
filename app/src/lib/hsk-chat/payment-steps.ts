import type { Hex, TypedData } from "./types";

/*
  The payment card's steps, with the server (step) and the clock passed in, so
  every path can be tested.

  After a signature or a submit, an answer can be lost, refused or late while
  the payment goes on. What happened is then never guessed and never prepared
  anew from here: the tools are asked how far this payment got (hsp_status),
  and the next step follows from that. A payment that was submitted is only
  ever asked about again.
*/

export type Confirmed = { payTo: Hex; payer: Hex; amountRaw: string };
export type Prepared = {
  payTo: Hex;
  payer: Hex;
  amount: { raw: string; formatted: string; token: string };
  typedData: TypedData;
  balanceSufficient: boolean | null;
  quoteExpiresAt?: string | number | null;
};

/** What is on the settlement chain so far: HSP's payment and the escrow's registration of it. */
export type Txs = { payment: Hex | null; register: Hex | null };
export const NO_TXS: Txs = { payment: null, register: null };

export type PayPhase =
  | { kind: "idle" }
  | { kind: "working"; label: string }
  | { kind: "prepared"; prep: Prepared }
  /** Signed, but whether the signature arrived is not known or it did not: the same one is sent again. */
  | { kind: "signed"; message: string }
  | { kind: "confirm"; prep: Prepared; confirmed: Confirmed; message?: string }
  | { kind: "waiting"; label: string; txs: Txs }
  /** The payment may be on its way: nothing is sent again, only asked about. */
  | { kind: "stopped"; message: string; txs: Txs }
  | { kind: "paid"; txs: Txs; amountRaw: string | null }
  /** Nothing more can come of this payment. */
  | { kind: "failed"; message: string; txs: Txs }
  /** Nothing was submitted: a new request to sign can be prepared. */
  | { kind: "error"; message: string };

/** A step the server refused, with its code. */
export class StepError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What the person signed and confirmed so far, kept beside the phase so that a lost answer does not lose it. */
export type Held = {
  prep: Prepared | null;
  signature: Hex | null;
  confirmed: Confirmed | null;
  /** Since when this payment is known to be signed, though not with a signature held here. */
  strangeSince?: number;
};

export type PayIo = {
  step: (action: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  set: (phase: PayPhase) => void;
  /** The payment is confirmed and registered, with its amount: told once. */
  paid: (amountRaw: string | null) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Date.now() until which a submitted payment is asked about by itself: the promise's expiry. */
  until: number;
  /** The card is still on the page. */
  alive: () => boolean;
};

export const POLL_MS = 3_000;
/** An HSP quote's life, with a minute to spare. */
export const QUOTE_MS = 6 * 60_000;
/** A submitted payment is asked about at least this long, even when the promise is about to expire. */
export const MIN_WAIT_MS = 180_000;
/** Answers missed in a row before the card stops asking by itself. */
export const MAX_MISSES = 5;

export type PayNext =
  | { kind: "paid"; txs: Txs; amountRaw: string | null }
  | { kind: "failed"; message: string; txs: Txs }
  | { kind: "wait"; label: string; txs: Txs }
  | { kind: "submit" }
  | { kind: "finalize" }
  | { kind: "prepare" };

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const hash = (v: unknown): Hex | null => (typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) && !/^0x0+$/.test(v) ? (v as Hex) : null);

const digits = (v: unknown): string | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? v : null);

/** Another party's own words, shown as theirs and cut short. */
function saying(who: string, v: unknown): string {
  const text = record(v).untrusted_text;
  return typeof text === "string" && text.trim() ? ` ${who}: “${text.trim().slice(0, 200)}”` : "";
}

/** What an hsp_status answer says comes next. */
export function nextOf(st: Record<string, unknown>): PayNext {
  const payment = record(st.payment);
  const register = record(st.register);
  const status = payment.status;
  const txs: Txs = { payment: hash(payment.txHash), register: hash(register.txHash) };
  const attributed = (status === "payment-safe" || status === "payment-finalized") && payment.attributionVerified === true;
  if (st.ready === true && attributed) return { kind: "paid", txs, amountRaw: digits(record(st.amount).raw) };
  if (status === "payment-failed") {
    return { kind: "failed", message: `HSP reported the payment as failed.${saying("HSP says", payment.statusReason)} This payment cannot be used: start a new chat to buy.`, txs };
  }
  if (register.state === "refused") {
    return { kind: "failed", message: `HSP confirmed the payment, but it was not registered with the escrow.${saying("The relay says", register.reason)} This payment cannot be used.`, txs };
  }
  switch (st.stage) {
    case "created":
    case "quote-expired":
      return { kind: "prepare" };
    case "prepared":
      return { kind: "finalize" };
    case "finalized":
      return { kind: "submit" };
  }
  const wait = (label: string): PayNext => ({ kind: "wait", label, txs });
  if (attributed) return wait(register.state === "failed" ? "HSP confirmed. The escrow registration failed: whoever runs the relay has to try it again…" : "HSP confirmed. Waiting for the escrow to register it…");
  if (status === "payment-safe" || status === "payment-finalized") return wait("HSP confirmed. Waiting for it to name this order…");
  if (st.stage === "submit-uncertain") return wait("Checking whether HSP received it…");
  return wait(typeof st.pendingLabel === "string" ? `${st.pendingLabel} at HSP…` : "Waiting for HSP to confirm…");
}

const message = (e: unknown) => (e instanceof Error && e.message ? e.message : "The payment step failed.");
const code = (e: unknown) => (e instanceof StepError ? e.code : "");

/** Refused because of the signature or who pays: the same signature would be refused again. */
const SIGN_AGAIN = new Set(["bad_signature", "signature_not_from_payer", "signature_check_failed", "payer_mismatch", "confirmation_mismatch", "invalid_arguments"]);
/** Preparing was refused because the payment is already further on. */
const FURTHER_ON = new Set(["already_submitted", "wrong_stage", "flow_changed"]);

const ASKED = "Nothing is sent twice: checking again only asks about this payment.";

export async function preparePayment(io: PayIo, held: Held, payer: string): Promise<void> {
  io.set({ kind: "working", label: "Preparing the payment…" });
  try {
    const prep = (await io.step("hsp_prepare", { payer })) as unknown as Prepared;
    held.prep = prep;
    held.signature = null;
    held.confirmed = null;
    io.set({ kind: "prepared", prep });
  } catch (e) {
    if (FURTHER_ON.has(code(e))) return checkPaymentAgain(io, held, message(e));
    io.set({ kind: "error", message: message(e) });
  }
}

/** Sends the held signature. What HSP will be told to pay must be what the card showed and the wallet signed. */
export async function finalizePayment(io: PayIo, held: Held): Promise<void> {
  const { prep, signature } = held;
  if (!prep || !signature) return;
  io.set({ kind: "working", label: "Sending your signature…" });
  let fin: Record<string, unknown>;
  try {
    fin = await io.step("hsp_finalize", { signature, confirmed: { payTo: prep.payTo, payer: prep.payer, amountRaw: prep.amount.raw } });
  } catch (e) {
    if (SIGN_AGAIN.has(code(e))) {
      held.signature = null;
      return io.set({ kind: "error", message: message(e) });
    }
    return checkPaymentAgain(io, held, message(e));
  }
  const c = fin.confirm as Confirmed | undefined;
  const same = c && c.payTo?.toLowerCase() === prep.payTo.toLowerCase() && c.payer?.toLowerCase() === prep.payer.toLowerCase() && c.amountRaw === prep.amount.raw;
  if (!same) return io.set({ kind: "failed", message: "The payment to submit differs from the one you signed. Nothing was submitted.", txs: NO_TXS });
  held.confirmed = c;
  io.set({ kind: "confirm", prep, confirmed: c });
}

export async function submitPayment(io: PayIo, held: Held): Promise<void> {
  const { confirmed } = held;
  if (!confirmed) return;
  io.set({ kind: "working", label: "Submitting to HSP…" });
  try {
    await io.step("hsp_submit", { confirmed });
  } catch (e) {
    return checkPaymentAgain(io, held, message(e));
  }
  return waitForPayment(io, held);
}

/** Asks how far this payment got, and goes on from there. Sends nothing. */
export async function checkPaymentAgain(io: PayIo, held: Held, why?: string): Promise<void> {
  io.set({ kind: "working", label: "Checking the payment…" });
  let st: Record<string, unknown>;
  try {
    st = await io.step("hsp_status", { refresh: true });
  } catch (e) {
    return io.set({ kind: "stopped", message: `${[...new Set([why, message(e)])].filter(Boolean).join(" ")} ${ASKED}`, txs: NO_TXS });
  }
  return goOn(io, held, nextOf(st), why);
}

async function goOn(io: PayIo, held: Held, next: PayNext, why?: string): Promise<void> {
  switch (next.kind) {
    case "wait":
      return waitForPayment(io, held, next);
    case "paid": {
      const signed = held.confirmed?.amountRaw ?? null;
      if (signed && next.amountRaw && signed !== next.amountRaw) {
        return io.set({ kind: "failed", message: "The payment was registered for another amount than the one you signed. This payment cannot be used.", txs: next.txs });
      }
      const amountRaw = signed ?? next.amountRaw;
      io.set({ kind: "paid", txs: next.txs, amountRaw });
      return io.paid(amountRaw);
    }
    case "failed":
      return io.set({ kind: "failed", message: next.message, txs: next.txs });
    case "finalize":
      if (held.prep && held.signature) return io.set({ kind: "signed", message: why ?? "The signature did not arrive. Nothing was submitted." });
      return io.set({ kind: "error", message: why ?? "The payment was prepared but not signed." });
    case "submit": {
      const { prep } = held;
      // The server takes a finalize only for exactly the prepared values, so a lost answer confirmed these.
      const confirmed = held.confirmed ?? (prep && held.signature ? { payTo: prep.payTo, payer: prep.payer, amountRaw: prep.amount.raw } : null);
      if (!prep || !confirmed) {
        // Its quote is not known here. The relay takes a new request only once it has expired: not offered before then.
        held.strangeSince ??= io.now();
        return io.now() - held.strangeSince >= QUOTE_MS
          ? io.set({ kind: "error", message: "This payment was signed but not submitted, and its quote has expired by now. Prepare it again and sign the new request." })
          : io.set({ kind: "stopped", message: "This payment was signed but not submitted, and the signature is not held here. Check again in five minutes: once its quote has expired, a new request can be prepared.", txs: NO_TXS });
      }
      held.confirmed = confirmed;
      return io.set({ kind: "confirm", prep, confirmed, message: why });
    }
    case "prepare":
      held.signature = null;
      held.confirmed = null;
      return io.set({ kind: "error", message: why ?? "The HSP quote expired before the payment was submitted. Prepare it again and sign the new request." });
  }
}

/** Asks about a submitted payment until it is paid, failed, or time is up. Misses in between are waited out. */
export async function waitForPayment(io: PayIo, held: Held, first?: Extract<PayNext, { kind: "wait" }>): Promise<void> {
  const until = Math.max(io.until, io.now() + MIN_WAIT_MS);
  let misses = 0;
  let txs = first?.txs ?? NO_TXS;
  io.set({ kind: "waiting", label: first?.label ?? "Waiting for HSP to confirm…", txs });
  if (first) await io.sleep(POLL_MS);
  while (io.alive()) {
    let st: Record<string, unknown> | null = null;
    try {
      st = await io.step("hsp_status", { refresh: true });
      misses = 0;
    } catch (e) {
      misses += 1;
      if (misses >= MAX_MISSES) return io.set({ kind: "stopped", message: `${message(e)} ${ASKED}`, txs });
    }
    if (!io.alive()) return;
    if (st) {
      const next = nextOf(st);
      if (next.kind !== "wait") return goOn(io, held, next);
      txs = { payment: next.txs.payment ?? txs.payment, register: next.txs.register ?? txs.register };
      if (io.now() >= until) {
        return io.set({ kind: "stopped", message: `${next.label.replace("…", ".")} It took longer than this card waits by itself. ${ASKED}`, txs });
      }
      io.set({ kind: "waiting", label: next.label, txs });
    }
    await io.sleep(POLL_MS);
  }
}
