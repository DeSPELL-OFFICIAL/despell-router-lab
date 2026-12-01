import { encodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import { SETTLE_ABI } from "./checks";
import { askForRecord, askSettlementAgain, canAskAgain, canSettle, readReceiptAgain, RECHECK_MS, sendTarget, sendTx, SLOT_TRIES, WAIT_MS, type Mined, type SendIo, type SendTarget, type Slot, type TxSend, type WalletTx } from "./settle-steps";
import type { Hex, PaymentCard, SettleCard, TxRequest, VerdictCard } from "./types";

/*
  Sending the settlement and the record with a wallet that declines, speeds up
  or cancels, and a chain that is slow; and what the tools are asked after.
*/

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const SIG = `0x${"11".repeat(65)}` as Hex;
const BUYER = A(0xb1);
const ESCROW = A(0xe5);
const TX: TxRequest = { to: ESCROW, data: "0x1234abcd", value: "0" };
const TARGET: SendTarget = { tx: TX, chainId: 11155111, account: BUYER, noun: "settlement", checkOk: true };
const late = () => new Error("timed out");

function setup(over: { sim?: boolean[]; send?: Array<Hex | Error>; wait?: Array<Mined | Error>; mined?: Record<string, { to: Hex | null; data: Hex; value: bigint } | Error>; block?: bigint | Error; slots?: Array<Slot | Error> } = {}) {
  let state: TxSend = { kind: "idle" };
  const states: TxSend[] = [];
  const sent: WalletTx[] = [];
  const waits: Array<[Hex, number]> = [];
  const slots: Array<Slot | null> = [];
  const slotsAsked: Array<[Hex, bigint]> = [];
  let slept = 0;
  const dones: Hex[] = [];
  let sims = 0;
  const take = <T,>(list: T[] | undefined, fallback: T): T => (list && list.length > 0 ? list.shift()! : fallback);
  const io: SendIo = {
    get: () => state,
    set: (s) => {
      state = s;
      states.push(s);
    },
    simulate: async () => {
      sims++;
      return take(over.sim, true);
    },
    send: async (t) => {
      sent.push(t);
      const r = take(over.send, H(1));
      if (r instanceof Error) throw r;
      return r;
    },
    block: async () => {
      if (over.block instanceof Error) throw over.block;
      return over.block ?? 100n;
    },
    slot: async (hash, since) => {
      slotsAsked.push([hash, since]);
      const r = take<Slot | Error>(over.slots, { from: BUYER, nonce: 7, since });
      if (r instanceof Error) throw r;
      return r;
    },
    sleep: async () => void slept++,
    wait: async (hash, ms, slot) => {
      waits.push([hash, ms]);
      slots.push(slot);
      const r = take<Mined | Error>(over.wait, { hash, status: "success" });
      if (r instanceof Error) throw r;
      return r;
    },
    transaction: async (hash) => {
      const r = over.mined?.[hash] ?? new Error("not found");
      if (r instanceof Error) throw r;
      return r;
    },
    done: (hash) => void dones.push(hash),
  };
  return { io, states, sent, waits, slots, slotsAsked, slept: () => slept, dones, state: () => state, sims: () => sims };
}

describe("sending a transaction from a card", () => {
  it("hands the wallet exactly the checked call, on the checked network, with no value, right after simulating it", async () => {
    const t = setup();
    await sendTx(t.io, TARGET);
    expect(t.sims()).toBe(1);
    expect(t.sent).toEqual([{ account: BUYER, chainId: 11155111, to: ESCROW, data: "0x1234abcd", value: 0n }]);
    expect(t.state()).toEqual({ kind: "done", hash: H(1) });
    expect(t.dones).toEqual([H(1)]);
    expect(t.waits).toEqual([[H(1), WAIT_MS]]);
  });

  it("does not send what fails its simulation or its check, or without a wallet or a network", async () => {
    const t = setup({ sim: [false] });
    await sendTx(t.io, TARGET);
    expect(t.state()).toEqual({ kind: "error", message: "The settlement no longer passes its simulation. Nothing was sent." });
    for (const bad of [{ checkOk: false }, { account: undefined }, { chainId: null }]) await sendTx(t.io, { ...TARGET, ...bad });
    expect(t.sent).toEqual([]);
    expect(t.sims()).toBe(1);
  });

  it("is never sent twice: not while it is sent, not without a receipt, not once done", async () => {
    for (const s of [{ kind: "sending" }, { kind: "sending", hash: H(1) }, { kind: "unconfirmed", hash: H(1), slot: null, message: "" }, { kind: "done", hash: H(1) }] as TxSend[]) {
      const t = setup();
      t.io.set(s);
      await sendTx(t.io, TARGET);
      expect(t.sent, s.kind).toEqual([]);
      expect(t.state()).toEqual(s);
    }
    // Two presses before the page draws again.
    const t = setup();
    await Promise.all([sendTx(t.io, TARGET), sendTx(t.io, TARGET)]);
    expect(t.sent).toHaveLength(1);
  });

  it("can be sent again after it was declined, and says nothing was sent", async () => {
    const t = setup({ send: [new Error("User rejected the request."), H(2)] });
    await sendTx(t.io, TARGET);
    expect(t.state()).toEqual({ kind: "error", message: "Declined in your wallet. Nothing was sent." });
    await sendTx(t.io, TARGET);
    expect(t.state()).toEqual({ kind: "done", hash: H(2) });
    expect(t.sims()).toBe(2);
  });

  it("a reverted transaction is not done", async () => {
    const t = setup({ wait: [{ hash: H(1), status: "reverted" }] });
    await sendTx(t.io, TARGET);
    expect(t.state()).toEqual({ kind: "error", hash: H(1), message: "The settlement transaction reverted." });
    expect(t.dones).toEqual([]);
  });

  it("sped up, the same call counts under the hash it was mined with", async () => {
    const t = setup({ wait: [{ hash: H(9), status: "success" }], mined: { [H(9)]: { to: ESCROW, data: "0x1234ABCD", value: 0n } } });
    await sendTx(t.io, TARGET);
    expect(t.state()).toEqual({ kind: "done", hash: H(9) });
    expect(t.dones).toEqual([H(9)]);
  });

  it("cancelled or replaced by another call, it was not sent, and can be", async () => {
    const others: Array<{ to: Hex | null; data: Hex; value: bigint }> = [
      { to: BUYER, data: "0x", value: 0n },
      { to: ESCROW, data: "0x1234abce", value: 0n },
      { to: A(9), data: "0x1234abcd", value: 0n },
      { to: ESCROW, data: "0x1234abcd", value: 1n },
      { to: null, data: "0x1234abcd", value: 0n },
    ];
    for (const other of others) {
      const t = setup({ send: [H(1), H(2)], wait: [{ hash: H(9), status: "success" }], mined: { [H(9)]: other } });
      await sendTx(t.io, TARGET);
      expect(t.state()).toEqual({ kind: "error", message: "Another transaction from your wallet took its place, so the settlement was not sent. You can send it again." });
      expect(t.dones).toEqual([]);
      await sendTx(t.io, TARGET);
      expect(t.state()).toEqual({ kind: "done", hash: H(2) });
      expect(t.dones).toEqual([H(2)]);
    }
  });

  it("says nothing of a replacement it cannot read, and reads again without sending", async () => {
    const t = setup({ wait: [{ hash: H(9), status: "success" }, late(), { hash: H(1), status: "success" }] });
    await sendTx(t.io, TARGET);
    expect(t.state()).toMatchObject({ kind: "unconfirmed", hash: H(1) });
    await readReceiptAgain(t.io, TARGET);
    expect(t.state()).toMatchObject({ kind: "unconfirmed", hash: H(1), message: expect.stringContaining("Still not confirmed") });
    await readReceiptAgain(t.io, TARGET);
    expect(t.state()).toEqual({ kind: "done", hash: H(1) });
    expect(t.sent).toHaveLength(1);
    expect(t.dones).toEqual([H(1)]);
    expect(t.waits.map((w) => w[1])).toEqual([WAIT_MS, RECHECK_MS, RECHECK_MS]);
    // Done: nothing more is read.
    await readReceiptAgain(t.io, TARGET);
    expect(t.waits).toHaveLength(3);
  });

  it("keeps who sent it, its nonce and the block before it for every later look", async () => {
    const slot = { from: BUYER, nonce: 7, since: 100n };
    const t = setup({ wait: [late(), late()], slots: [late(), slot] });
    await sendTx(t.io, TARGET);
    expect(t.state()).toMatchObject({ kind: "unconfirmed", slot });
    await readReceiptAgain(t.io, TARGET);
    expect(t.state()).toMatchObject({ kind: "unconfirmed", slot, message: expect.stringContaining("look there too") });
    expect(t.slots).toEqual([slot, slot]);
    expect(t.slotsAsked).toEqual([[H(1), 100n], [H(1), 100n]]);
    expect(t.slept()).toBe(1);
    // Never known to the node, or the block not read: waited for by its hash alone.
    const never = setup({ slots: Array.from({ length: SLOT_TRIES }, late) });
    await sendTx(never.io, TARGET);
    expect(never.slots).toEqual([null]);
    const blind = setup({ block: late() });
    await sendTx(blind.io, TARGET);
    expect(blind.slots).toEqual([null]);
    expect([never.state().kind, blind.state().kind]).toEqual(["done", "done"]);
  });

  it("targets only a network this page has", () => {
    expect(sendTarget(TX, 11155111, [8453, 11155111], BUYER, "settlement", true)).toEqual(TARGET);
    expect(sendTarget(TX, 133, [8453, 11155111], BUYER, "settlement", true).chainId).toBeNull();
    expect(sendTarget(TX, 11155111, [11155111], undefined, "record", false)).toMatchObject({ account: undefined, noun: "record", checkOk: false });
  });

  it("finds on a later look that it was cancelled, or reverted", async () => {
    const t = setup({ wait: [late(), { hash: H(9), status: "success" }], mined: { [H(9)]: { to: BUYER, data: "0x", value: 0n } } });
    await sendTx(t.io, TARGET);
    await readReceiptAgain(t.io, TARGET);
    expect(t.state()).toMatchObject({ kind: "error", message: expect.stringContaining("was not sent") });
    const r = setup({ wait: [late(), { hash: H(1), status: "reverted" }] });
    await sendTx(r.io, TARGET);
    await readReceiptAgain(r.io, TARGET);
    expect(r.state()).toMatchObject({ kind: "error", hash: H(1) });
    expect([...t.dones, ...r.dones]).toEqual([]);
  });
});

const MESSAGE = {
  orderId: H(1),
  buyer: BUYER,
  promiseHash: H(2),
  settlementChainId: "11155111",
  escrow: ESCROW,
  kind: 2,
  sellerShareBps: 0,
  tca: { chainId: "8453", blockNumber: "64225034", routeHash: H(3), bestRouteHash: H(4), routeOut: "999", bestOut: "1000", diffBps: -50 },
};
type Message = typeof MESSAGE;
const settleTx = (m: Message = MESSAGE, to: Hex = ESCROW): TxRequest => ({
  to,
  value: "0",
  data: encodeFunctionData({
    abi: SETTLE_ABI,
    functionName: "settle",
    args: [{ ...m, settlementChainId: BigInt(m.settlementChainId), tca: { ...m.tca, chainId: BigInt(m.tca.chainId), blockNumber: BigInt(m.tca.blockNumber), routeOut: BigInt(m.tca.routeOut), bestOut: BigInt(m.tca.bestOut) } }, SIG],
  }),
});
const verdict = { kind: "verdict", verdict: "refund", signer: BUYER, typedData: { domain: {}, types: {}, primaryType: "Verdict", message: MESSAGE } } as unknown as VerdictCard;
const payment = { payTo: ESCROW, settlement: { chainId: 11155111 } } as unknown as PaymentCard;
const card = (settle: Partial<SettleCard["settle"]> = {}, record: Partial<SettleCard["record"]> = {}, over: Partial<SettleCard> = {}): SettleCard => ({
  kind: "settle_and_record",
  commitmentId: "c_1",
  verdict: "refund",
  signer: { address: BUYER, verified: true },
  settle: { chain: { id: 11155111, name: "Ethereum Sepolia" }, escrow: ESCROW, status: "ready", tx: settleTx(), ...settle },
  record: { chain: { id: 177, name: "HashKey Chain" }, escrow: A(0x177), status: "waiting_settlement", settlementNetwork: "HSP QA Ethereum Sepolia", settlementTx: null, tx: null, reason: null, ...record },
  mode: { hsp: "live", contracts: { settlement: "deployed", record177: "deployed" } },
  badges: [],
  ...over,
});

describe("asking for the record of a mined settlement", () => {
  const ask = async (answer: SettleCard | Error) => {
    const asked: Array<Record<string, unknown>> = [];
    const r = await askForRecord(
      async (args) => {
        asked.push(args);
        if (answer instanceof Error) throw answer;
        return { card: answer };
      },
      card(),
      verdict,
      payment,
      BUYER,
      H(5),
    );
    return { ...r, asked };
  };

  it("names exactly the mined hash and the settled signature, and takes only that settlement's record", async () => {
    const ready = card({}, { status: "ready", settlementTx: H(5), tx: TX });
    const r = await ask(ready);
    expect(r.asked).toEqual([{ commitmentId: "c_1", verdictSig: SIG, settlementTx: H(5) }]);
    expect(r).toMatchObject({ record: ready.record, message: null });
    for (const wrong of [
      card({}, { status: "ready", settlementTx: H(6), tx: TX }),
      card({ tx: settleTx(MESSAGE, A(9)) }, { status: "ready", settlementTx: H(5), tx: TX }),
      card({ tx: null }, { status: "ready", settlementTx: H(5), tx: TX }),
      card({}, { status: "ready", settlementTx: H(5), tx: TX }, { commitmentId: "c_2" }),
    ]) {
      const bad = await ask(wrong);
      expect(bad.record).toBeNull();
      expect(bad.message).not.toBe("");
      expect(bad.message).not.toBeNull();
    }
  });

  it("shows why it is not ready, and does not call an answer it could not read another settlement", async () => {
    const pending = await ask(card({}, { reason: "The settlement network does not show this transaction yet." }));
    expect(pending).toMatchObject({ record: { status: "waiting_settlement" }, message: "The settlement network does not show this transaction yet." });
    const unread = await ask(card({ status: "unknown", tx: null }, { reason: "The settlement network could not be read, so this settlement is not confirmed yet." }));
    expect(unread.message).toBe("The settlement network could not be read, so this settlement is not confirmed yet.");
    expect((await ask(card({}, { status: "unknown" }))).message).toBe("Could not be read just now.");
    expect((await ask(new Error("The server did not answer."))).message).toBe("The server did not answer.");
  });
});

describe("a settlement that could not be read at first", () => {
  const unread = card({ status: "unknown", tx: null });
  const ask = async (answer: unknown) => {
    const asked: Array<Record<string, unknown>> = [];
    const r = await askSettlementAgain(
      async (args) => {
        asked.push(args);
        if (answer instanceof Error) throw answer;
        return { card: answer };
      },
      unread,
      verdict,
      payment,
      BUYER,
      SIG,
    );
    return { ...r, asked };
  };

  it("can be asked for again only then, with the reported signature, and never after a settlement", () => {
    expect(canAskAgain(unread, SIG, false)).toBe(true);
    expect(canAskAgain(unread, SIG, true)).toBe(false);
    expect(canAskAgain(unread, undefined, false)).toBe(false);
    for (const status of ["ready", "simulated", "not_deployed"] as const) expect(canAskAgain(card({ status }), SIG, false)).toBe(false);
  });

  it("is the first call again, and follows what is read: ready, not deployed, or still unread", async () => {
    const ready = await ask(card());
    expect(ready.asked).toEqual([{ commitmentId: "c_1", verdictSig: SIG }]);
    expect(ready).toMatchObject({ card: card(), message: null });
    expect((await ask(card({ status: "not_deployed", tx: null }))).card?.settle.status).toBe("not_deployed");
    const still = await ask(unread);
    expect(still.card?.settle.status).toBe("unknown");
    expect(still.message).toContain("Still could not be read");
    expect(await ask(new Error("The server did not answer."))).toMatchObject({ card: null, message: "The server did not answer." });
  });

  it("refuses an answer with another sale, verdict, escrow, network, order or call", async () => {
    const wrong = [
      undefined,
      card({}, {}, { commitmentId: "c_2" }),
      card({}, {}, { signer: { address: A(9), verified: true } }),
      card({}, {}, { signer: { address: BUYER, verified: false } }),
      card({}, {}, { verdict: "buy" }),
      card({ escrow: A(9) }),
      card({ escrow: A(9), tx: settleTx(MESSAGE, A(9)) }),
      card({ chain: { id: 1, name: "Ethereum" } }),
      card({ tx: settleTx({ ...MESSAGE, orderId: H(9) }) }),
      card({ tx: settleTx({ ...MESSAGE, sellerShareBps: 1 }) }),
      card({ tx: { ...settleTx(), value: "1" } }),
      card({ status: "unknown" }),
    ];
    for (const w of wrong) {
      const r = await ask(w);
      expect(r.card, JSON.stringify(w)?.slice(0, 200)).toBeNull();
      expect(r.message).toBeTruthy();
    }
  });
});

describe("the settlement's button", () => {
  it("needs the verified signature, a ready settlement and its call", () => {
    expect(canSettle(card(), true)).toBe(true);
    expect(canSettle(card(), false)).toBe(false);
    expect(canSettle(card({ tx: null }), true)).toBe(false);
    for (const status of ["unknown", "simulated", "not_deployed"] as const) expect(canSettle(card({ status }), true)).toBe(false);
  });
});
