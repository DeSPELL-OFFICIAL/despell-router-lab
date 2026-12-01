import { describe, expect, it } from "vitest";
import { checkPaymentAgain, finalizePayment, MAX_MISSES, MIN_WAIT_MS, nextOf, NO_TXS, POLL_MS, preparePayment, QUOTE_MS, StepError, submitPayment, waitForPayment, type Held, type PayIo, type PayPhase, type Prepared } from "./payment-steps";
import type { Hex } from "./types";

/*
  The payment card with a server that loses, refuses or delays its answers. A
  payment that was submitted is never prepared, signed or submitted again: it
  is only asked about, for as long as it takes, and one press away after that.
*/

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const SIG = `0x${"11".repeat(65)}` as Hex;
const PREP: Prepared = { payTo: A(1), payer: A(2), amount: { raw: "100000", formatted: "0.1", token: "USDC" }, typedData: { domain: {}, types: {}, primaryType: "T", message: {} }, balanceSufficient: true };
const CONFIRM = { payTo: A(1), payer: A(2), amountRaw: "100000" };
const SUBMITTED = { stage: "submitted", payment: { status: "payment-processing", attributionVerified: true, txHash: H(7) }, ready: false };
const PAID = { stage: "submitted", payment: { status: "payment-safe", attributionVerified: true, txHash: H(7) }, register: { state: "confirmed", txHash: H(8), reason: null }, ready: true };
const lost = () => new StepError("hsp_unavailable", "The HSP relay did not answer.");

type Answer = Record<string, unknown> | Error;
/** A server that answers each action from its list in turn; the last one stays. */
function setup(answers: Record<string, Answer[]>, over: { until?: number; held?: Partial<Held> } = {}) {
  const phases: PayPhase[] = [];
  const calls: Array<{ action: string; args: Record<string, unknown> }> = [];
  let clock = 0;
  let told = 0;
  let here = true;
  const held: Held = { prep: PREP, signature: SIG, confirmed: CONFIRM, ...over.held };
  const io: PayIo = {
    step: async (action, args) => {
      calls.push({ action, args });
      const list = answers[action] ?? [];
      const a = list.length > 1 ? list.shift()! : list[0];
      if (!a) throw new Error(`unexpected ${action}`);
      if (a instanceof Error) throw a;
      return a;
    },
    set: (p) => void phases.push(p),
    paid: () => void told++,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    until: over.until ?? 0,
    alive: () => here,
  };
  return { io, held, phases, calls, last: () => phases.at(-1)!, told: () => told, leave: () => (here = false), clock: () => clock, actions: () => calls.map((c) => c.action) };
}

describe("what a payment's status says comes next", () => {
  it("is paid only when ready, confirmed and attributed", () => {
    expect(nextOf(PAID)).toEqual({ kind: "paid", txs: { payment: H(7), register: H(8) } });
    expect(nextOf({ ...PAID, ready: false }).kind).toBe("wait");
    expect(nextOf({ ...PAID, payment: { ...PAID.payment, attributionVerified: null } }).kind).toBe("wait");
    expect(nextOf({ ...PAID, payment: { ...PAID.payment, status: "payment-included" } }).kind).toBe("wait");
  });

  it("tells HSP's confirmation apart from the wait for the escrow's registration", () => {
    const label = (st: Record<string, unknown>) => (nextOf(st) as { label?: string }).label;
    expect(label(SUBMITTED)).toBe("Waiting for HSP to confirm…");
    expect(label({ ...PAID, ready: false, register: null })).toBe("HSP confirmed. Waiting for the escrow to register it…");
    expect(label({ ...PAID, ready: false, register: { state: "sent", txHash: H(8) } })).toBe("HSP confirmed. Waiting for the escrow to register it…");
    expect(label({ ...PAID, ready: false, register: { state: "failed" } })).toContain("registration failed: whoever runs the relay has to try it again");
    expect(label({ ...PAID, ready: false, payment: { status: "payment-safe", attributionVerified: false } })).toContain("name this order");
    expect(label({ ...SUBMITTED, pendingLabel: "Pending confirmation" })).toBe("Pending confirmation at HSP…");
    expect(label({ stage: "submit-uncertain", payment: null })).toContain("whether HSP received it");
    // A state this page does not know is neither success nor failure.
    expect(nextOf({ stage: "something-new", payment: { status: "payment-odd" } }).kind).toBe("wait");
  });

  it("gives the reason of a payment that failed or was not registered, as theirs", () => {
    const failed = nextOf({ stage: "submitted", payment: { status: "payment-failed", statusReason: { untrusted_text: "insufficient funds" }, txHash: H(7) } });
    expect(failed).toMatchObject({ kind: "failed", txs: { payment: H(7) } });
    expect((failed as { message: string }).message).toContain("HSP says: “insufficient funds”");
    const refused = nextOf({ ...PAID, ready: false, register: { state: "refused", txHash: null, reason: { untrusted_text: "x".repeat(900) } } });
    expect(refused.kind).toBe("failed");
    expect((refused as { message: string }).message.length).toBeLessThan(400);
  });
});

describe("after submitting", () => {
  it("waits through answers that are lost, and is paid once", async () => {
    const t = setup({ hsp_submit: [SUBMITTED], hsp_status: [lost(), SUBMITTED, lost(), lost(), PAID] });
    await submitPayment(t.io, t.held);
    expect(t.last()).toEqual({ kind: "paid", txs: { payment: H(7), register: H(8) } });
    expect(t.told()).toBe(1);
    expect(t.actions().filter((a) => a !== "hsp_status")).toEqual(["hsp_submit"]);
  });

  it("a lost submit answer leads to asking, not to preparing or submitting again", async () => {
    const t = setup({ hsp_submit: [lost()], hsp_status: [SUBMITTED, PAID] });
    await submitPayment(t.io, t.held);
    expect(t.last().kind).toBe("paid");
    expect(t.actions()).toEqual(["hsp_submit", "hsp_status", "hsp_status"]);
  });

  it("a submit that never reached the relay can be submitted again by the person, with the same signature", async () => {
    const t = setup({ hsp_submit: [lost()], hsp_status: [{ stage: "finalized", payment: null }] });
    await submitPayment(t.io, t.held);
    expect(t.last()).toEqual({ kind: "confirm", prep: PREP, confirmed: CONFIRM, message: "The HSP relay did not answer." });
    expect(t.actions()).not.toContain("hsp_prepare");
  });

  it("an expired quote at submit asks for a new request, with its reason", async () => {
    const t = setup({ hsp_submit: [new StepError("quote_expired", "The HSP quote expired.")], hsp_status: [{ stage: "quote-expired", payment: null }] });
    await submitPayment(t.io, t.held);
    expect(t.last()).toEqual({ kind: "error", message: "The HSP quote expired." });
    expect(t.held.signature).toBeNull();
  });

  it("stops by itself after several lost answers, and one press takes it up again", async () => {
    const t = setup({ hsp_submit: [SUBMITTED], hsp_status: [...Array.from({ length: MAX_MISSES }, lost), PAID] });
    await submitPayment(t.io, t.held);
    expect(t.last().kind).toBe("stopped");
    expect((t.last() as { message: string }).message).toContain("Nothing is sent twice");
    await checkPaymentAgain(t.io, t.held);
    expect(t.last().kind).toBe("paid");
    expect(t.told()).toBe(1);
    expect(t.actions().filter((a) => a !== "hsp_status")).toEqual(["hsp_submit"]);
  });

  it("counts only answers lost in a row", async () => {
    const t = setup({ hsp_submit: [SUBMITTED], hsp_status: [...Array.from({ length: 2 * MAX_MISSES }, () => [lost(), SUBMITTED]).flat(), PAID] });
    await submitPayment(t.io, t.held);
    expect(t.last().kind).toBe("paid");
  });

  it("waits until the promise expires, and no less than three minutes", async () => {
    const t = setup({ hsp_submit: [SUBMITTED], hsp_status: [SUBMITTED] }, { until: 1_200_000 });
    await submitPayment(t.io, t.held);
    expect(t.last()).toMatchObject({ kind: "stopped", txs: { payment: H(7) } });
    expect(t.clock()).toBeGreaterThanOrEqual(1_200_000);
    expect(t.calls.length).toBeGreaterThan(60);
    const late = setup({ hsp_status: [SUBMITTED] }, { until: 0 });
    await waitForPayment(late.io, late.held);
    expect(late.clock()).toBeGreaterThanOrEqual(MIN_WAIT_MS);
    expect(late.clock()).toBeLessThan(MIN_WAIT_MS + 3 * POLL_MS);
  });

  it("stops asking when the card is gone", async () => {
    const t = setup({ hsp_status: [SUBMITTED] }, { until: 10_000_000 });
    const sleep = t.io.sleep;
    t.io.sleep = async (ms) => {
      await sleep(ms);
      if (t.calls.length === 3) t.leave();
    };
    await waitForPayment(t.io, t.held);
    expect(t.calls).toHaveLength(3);
    expect(t.told()).toBe(0);
  });

  it("ends on a failed payment with its reason", async () => {
    const t = setup({ hsp_submit: [SUBMITTED], hsp_status: [{ stage: "submitted", payment: { status: "payment-failed", statusReason: { untrusted_text: "reverted" } } }] });
    await submitPayment(t.io, t.held);
    expect(t.last().kind).toBe("failed");
    expect((t.last() as { message: string }).message).toContain("reverted");
  });
});

describe("after signing", () => {
  it("shows the confirmation only when it is exactly what was signed", async () => {
    const t = setup({ hsp_finalize: [{ confirm: CONFIRM }] }, { held: { confirmed: null } });
    await finalizePayment(t.io, t.held, "100000");
    expect(t.last()).toEqual({ kind: "confirm", prep: PREP, confirmed: CONFIRM });
    for (const other of [{ ...CONFIRM, payTo: A(9) }, { ...CONFIRM, payer: A(9) }, { ...CONFIRM, amountRaw: "100001" }]) {
      const bad = setup({ hsp_finalize: [{ confirm: other }] }, { held: { confirmed: null } });
      await finalizePayment(bad.io, bad.held, "100000");
      expect(bad.last().kind).toBe("failed");
      expect(bad.held.confirmed).toBeNull();
    }
  });

  it("a lost answer goes on from where the payment is, with the same signature", async () => {
    const there = setup({ hsp_finalize: [lost()], hsp_status: [{ stage: "finalized", payment: null }] }, { held: { confirmed: null } });
    await finalizePayment(there.io, there.held, "100000");
    expect(there.last()).toMatchObject({ kind: "confirm", confirmed: CONFIRM });
    const not = setup({ hsp_finalize: [lost(), { confirm: CONFIRM }], hsp_status: [{ stage: "prepared", payment: null }] }, { held: { confirmed: null } });
    await finalizePayment(not.io, not.held, "100000");
    expect(not.last()).toEqual({ kind: "signed", message: "The HSP relay did not answer." });
    await finalizePayment(not.io, not.held, "100000");
    expect(not.last()).toMatchObject({ kind: "confirm" });
    expect(not.calls.filter((c) => c.action === "hsp_finalize").map((c) => c.args.signature)).toEqual([SIG, SIG]);
    for (const t of [there, not]) expect(t.actions()).not.toContain("hsp_prepare");
  });

  it("a refused signature is asked for anew, and so is an expired quote", async () => {
    const refused = setup({ hsp_finalize: [new StepError("signature_not_from_payer", "Not from the payer.")] }, { held: { confirmed: null } });
    await finalizePayment(refused.io, refused.held, "100000");
    expect(refused.last()).toEqual({ kind: "error", message: "Not from the payer." });
    expect(refused.held.signature).toBeNull();
    const expired = setup({ hsp_finalize: [new StepError("quote_expired", "The HSP quote expired.")], hsp_status: [{ stage: "quote-expired" }] }, { held: { confirmed: null } });
    await finalizePayment(expired.io, expired.held, "100000");
    expect(expired.last()).toEqual({ kind: "error", message: "The HSP quote expired." });
  });

  it("offers a new request for a signature it does not hold only once that quote has expired", async () => {
    const t = setup({ hsp_status: [{ stage: "finalized", payment: null }] }, { held: { prep: null, signature: null, confirmed: null } });
    await checkPaymentAgain(t.io, t.held);
    expect(t.last()).toMatchObject({ kind: "stopped", message: expect.stringContaining("Check again in five minutes") });
    await t.io.sleep(QUOTE_MS - 1);
    await checkPaymentAgain(t.io, t.held);
    expect(t.last().kind).toBe("stopped");
    await t.io.sleep(1);
    await checkPaymentAgain(t.io, t.held);
    expect(t.last()).toMatchObject({ kind: "error", message: expect.stringContaining("Prepare it again") });
    expect(t.actions()).not.toContain("hsp_prepare");
  });

  it("never says where the payment is when it could not be asked", async () => {
    const t = setup({ hsp_finalize: [lost()], hsp_status: [lost()] }, { held: { confirmed: null } });
    await finalizePayment(t.io, t.held, "100000");
    expect(t.last()).toEqual({ kind: "stopped", message: "The HSP relay did not answer. Nothing is sent twice: checking again only asks about this payment.", txs: NO_TXS });
  });
});

describe("preparing", () => {
  it("drops an older signature, and finds a payment that is already further on", async () => {
    const t = setup({ hsp_prepare: [PREP as unknown as Record<string, unknown>] });
    await preparePayment(t.io, t.held, A(2));
    expect(t.last()).toEqual({ kind: "prepared", prep: PREP });
    expect(t.held).toEqual({ prep: PREP, signature: null, confirmed: null });
    const on = setup({ hsp_prepare: [new StepError("already_submitted", "This payment was already submitted.")], hsp_status: [PAID] });
    await preparePayment(on.io, on.held, A(2));
    expect(on.last().kind).toBe("paid");
    const no = setup({ hsp_prepare: [new StepError("payment_wrong_amount", "The payment amount is not the route fee.")] });
    await preparePayment(no.io, no.held, A(2));
    expect(no.last()).toEqual({ kind: "error", message: "The payment amount is not the route fee." });
  });
});
