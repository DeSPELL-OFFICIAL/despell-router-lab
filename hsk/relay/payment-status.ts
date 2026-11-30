/*
  HSP payment states (HSP Seoul guide section 8 and the Cart Mandate status table).

  - Keep querying: payment-required (not paid yet), payment-submitted,
    payment-verified, payment-processing, payment-included, payment-timeout
    (recoverable; no new order).
  - Stop: payment-safe (half of final), payment-finalized (irreversible),
    payment-failed.
  - An unknown state is neither success nor failure: it is shown as it is and
    queried again (guide: "Do not infer").

  The escrow `register` happens only at payment-safe or later with
  `attribution_verified` exactly true. Payments are queried every 15 seconds;
  after 10 minutes without a stop state they show as pending with both ids.
*/

export type PaymentPhase = "poll" | "safe" | "finalized" | "failed" | "unknown";

export const POLL_STATUSES: ReadonlySet<string> = new Set([
  "payment-required",
  "payment-submitted",
  "payment-verified",
  "payment-processing",
  "payment-included",
  "payment-timeout",
]);

export const QUERY_INTERVAL_MS = 15_000;
export const PENDING_CONFIRMATION_AFTER_MS = 10 * 60_000;
export const PENDING_LABEL = "Pending confirmation";

/**
  How often a submitted payment is queried on its own: every 15 seconds for 30 minutes after submitting (past the
  10-minute pending mark too), then every minute up to 2 hours, every 5 minutes up to a day, and not at all after a
  day (null; a manual refresh still works). A payment that never reaches a stop state does not poll HSP forever.
*/
export function autoQueryIntervalMs(submittedAtMs: number | null, nowMs: number): number | null {
  if (submittedAtMs === null) return QUERY_INTERVAL_MS;
  const elapsed = nowMs - submittedAtMs;
  if (elapsed < 30 * 60_000) return QUERY_INTERVAL_MS;
  if (elapsed < 2 * 60 * 60_000) return 60_000;
  if (elapsed < 24 * 60 * 60_000) return 5 * 60_000;
  return null;
}

export function classifyPaymentStatus(status: unknown): PaymentPhase {
  if (typeof status !== "string") return "unknown";
  if (POLL_STATUSES.has(status)) return "poll";
  if (status === "payment-safe") return "safe";
  if (status === "payment-finalized") return "finalized";
  if (status === "payment-failed") return "failed";
  return "unknown";
}

export function isStopPhase(phase: PaymentPhase): boolean {
  return phase === "safe" || phase === "finalized" || phase === "failed";
}

export type QueriedPayment = {
  status: string | null;
  phase: PaymentPhase;
  /** true or false; null when missing or of another type (null counts as not verified). */
  attributionVerified: boolean | null;
  flowId: string | null;
  paymentRequestId: string | null;
  txHash: string | null;
  payer: string | null;
  payTo: string | null;
  tokenAddress: string | null;
  statusReason: string | null;
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
  Reads a `query_payment` result. The guide names `attribution_verified` and `payment.status`,
  `payment.tx_signature`, `payment.to_pay_address`, `payment.payer_address`, `payment.status_reason`. A status at the
  top level is taken too.
*/
export function readQueriedPayment(raw: unknown): QueriedPayment {
  const top = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const inner = top.payment && typeof top.payment === "object" && !Array.isArray(top.payment) ? (top.payment as Record<string, unknown>) : top;
  // Only a short code is a status. Anything else (long text) counts as no status: unknown.
  const rawStatus = text(inner.status) ?? text(top.status);
  const status = rawStatus && /^[A-Za-z0-9_-]{1,64}$/u.test(rawStatus) ? rawStatus : null;
  const attribution = top.attribution_verified ?? inner.attribution_verified;
  return {
    status,
    phase: classifyPaymentStatus(status),
    attributionVerified: typeof attribution === "boolean" ? attribution : null,
    flowId: text(inner.flow_id) ?? text(top.flow_id),
    paymentRequestId: text(inner.payment_request_id) ?? text(top.payment_request_id),
    txHash: text(inner.tx_signature),
    payer: text(inner.payer_address),
    payTo: text(inner.to_pay_address),
    tokenAddress: text(inner.token_address),
    statusReason: text(inner.status_reason),
  };
}

/** May the escrow order be registered: payment-safe or payment-finalized, and attributed to our merchant exactly. */
export function paymentAllowsRegister(payment: Pick<QueriedPayment, "phase" | "attributionVerified">): boolean {
  return (payment.phase === "safe" || payment.phase === "finalized") && payment.attributionVerified === true;
}

/** Ten minutes after submitting without a stop state, the payment shows as pending confirmation. */
export function isPendingConfirmation(submittedAtMs: number | null, nowMs: number, phase: PaymentPhase | null): boolean {
  if (submittedAtMs === null) return false;
  if (phase !== null && isStopPhase(phase)) return false;
  return nowMs - submittedAtMs > PENDING_CONFIRMATION_AFTER_MS;
}
