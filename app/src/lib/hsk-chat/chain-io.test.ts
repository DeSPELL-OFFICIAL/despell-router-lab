import { createPublicClient, custom, MethodNotFoundRpcError, numberToHex } from "viem";
import { sepolia } from "viem/chains";
import { describe, expect, it } from "vitest";
import { chainIo, type ChainClient } from "./chain-io";
import { readReceiptAgain, sendTx, type SendIo, type SendTarget, type TxSend, type WalletTx } from "./settle-steps";
import type { Hex } from "./types";

/*
  The chain as a card reads it: a real viem client over a small node of our
  own, which forgets a replaced transaction and does not know
  eth_getTransactionBySenderAndNonce, as public nodes may not.
*/

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const BUYER = A(0xb1);
const ESCROW = A(0xe5);
const CALL = "0x1234abcd" as Hex;
const TARGET: SendTarget = { tx: { to: ESCROW, data: CALL, value: "0" }, chainId: 11155111, account: BUYER, noun: "settlement", checkOk: true };

type NodeTx = { hash: Hex; to: Hex; input: Hex; nonce: number; from?: Hex; value?: bigint; block?: number; status?: "0x1" | "0x0" };

/** `knows`: whether the node answers eth_getTransactionBySenderAndNonce. */
function node(start: { nonce: number; knows?: boolean }) {
  let head = 100;
  const txs = new Map<string, NodeTx>();
  const asked: string[] = [];
  const from = (t: NodeTx) => t.from ?? BUYER;
  const shown = (t: NodeTx) => ({
    hash: t.hash,
    from: from(t),
    to: t.to,
    input: t.input,
    nonce: numberToHex(t.nonce),
    value: numberToHex(t.value ?? 0n),
    blockNumber: t.block === undefined ? null : numberToHex(t.block),
    blockHash: t.block === undefined ? null : H(t.block),
    transactionIndex: t.block === undefined ? null : "0x0",
    gas: "0x1",
    gasPrice: "0x1",
    type: "0x0",
    v: "0x0",
    r: H(1),
    s: H(1),
  });
  const mined = () => [...txs.values()].filter((t) => t.block !== undefined && t.block <= head);
  const answer = (method: string, p: unknown[]): unknown => {
    switch (method) {
      case "eth_chainId":
        return "0xaa36a7";
      case "eth_blockNumber":
        return numberToHex(head);
      case "eth_getTransactionByHash": {
        const t = txs.get(p[0] as string);
        return t ? shown(t) : null;
      }
      case "eth_getTransactionBySenderAndNonce": {
        if (!start.knows) throw new MethodNotFoundRpcError(new Error("no such method"), { method });
        const t = [...txs.values()].find((x) => from(x) === p[0] && numberToHex(x.nonce) === p[1]);
        return t ? shown(t) : null;
      }
      case "eth_getTransactionReceipt": {
        const t = mined().find((x) => x.hash === p[0]);
        return t ? { transactionHash: t.hash, status: t.status ?? "0x1", blockNumber: numberToHex(t.block!), blockHash: H(t.block!), from: from(t), to: t.to, logs: [], logsBloom: "0x", gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", transactionIndex: "0x0", type: "0x0", contractAddress: null } : null;
      }
      case "eth_getTransactionCount": {
        const at = p[1] === "latest" ? head : Number(BigInt(p[1] as Hex));
        return numberToHex(start.nonce + mined().filter((t) => t.block! <= at && from(t) === p[0] && t.nonce >= start.nonce).length);
      }
      case "eth_getBlockByNumber": {
        const at = p[0] === "latest" ? head : Number(BigInt(p[0] as Hex));
        return { number: numberToHex(at), hash: H(at), transactions: mined().filter((t) => t.block === at).map(shown), timestamp: "0x1", baseFeePerGas: "0x1", difficulty: "0x0", gasLimit: "0x1", gasUsed: "0x0", size: "0x0" };
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  const client = createPublicClient({
    chain: sepolia,
    pollingInterval: 5,
    cacheTime: 0,
    transport: custom({ request: async ({ method, params }: { method: string; params?: unknown[] }) => (asked.push(method), answer(method, params ?? [])) }, { retryCount: 0 }),
  });
  return {
    client: client as unknown as ChainClient,
    asked,
    add: (t: NodeTx) => void txs.set(t.hash, t),
    drop: (hash: Hex) => void txs.delete(hash),
    advance: (n = 1) => void (head += n),
    head: () => head,
  };
}

/** The driver on this node, with waits of a tenth of a second. `send`: what the wallet does. */
function driver(n: ReturnType<typeof node>, send: () => Hex) {
  let state: TxSend = { kind: "idle" };
  const sent: WalletTx[] = [];
  const dones: Hex[] = [];
  const io = chainIo(n.client, async (t) => {
    sent.push(t);
    return send();
  });
  const full: SendIo = {
    ...io,
    wait: (hash, _ms, slot) => io.wait(hash, 100, slot),
    get: () => state,
    set: (s) => void (state = s),
    simulate: async () => true,
    sleep: async () => {},
    done: (h) => void dones.push(h),
  };
  return { io: full, sent, dones, state: () => state };
}
const ORIGINAL: NodeTx = { hash: H(1), to: ESCROW, input: CALL, nonce: 7 };

describe("sending over a viem client", () => {
  it("hands the wallet the call as it is, and only on the client's own network", async () => {
    const n = node({ nonce: 7 });
    const wallet: WalletTx[] = [];
    const io = chainIo(n.client, async (t) => (wallet.push(t), H(1)));
    const tx: WalletTx = { account: BUYER, chainId: 11155111, to: ESCROW, data: CALL, value: 0n };
    expect(await io.send(tx)).toBe(H(1));
    expect(wallet).toEqual([tx]);
    await expect(io.send({ ...tx, chainId: 8453 })).rejects.toThrow("another network");
    await expect(chainIo(undefined, async () => H(1)).send(tx)).rejects.toThrow();
    expect(wallet).toHaveLength(1);
  });

  it("reads the mined receipt and the mined call, not the asked hash or the card's own", async () => {
    const n = node({ nonce: 7 });
    n.add({ ...ORIGINAL, hash: H(3), to: A(3), input: "0x99", value: 5n, block: 100, status: "0x0" });
    const io = chainIo(n.client, async () => H(1));
    expect(await io.wait(H(3), 100, null)).toEqual({ hash: H(3), status: "reverted" });
    expect(await io.transaction(H(3))).toEqual({ to: A(3), data: "0x99", value: 5n });
    expect(await io.slot(H(3), 90n)).toEqual({ from: BUYER, nonce: 7, since: 90n });
    await expect(io.slot(H(4), 90n)).rejects.toThrow();
    expect(await io.block()).toBe(100n);
  });

  it("confirms a transaction that is mined while it is waited for", async () => {
    const n = node({ nonce: 7 });
    const d = driver(n, () => (n.add(ORIGINAL), setTimeout(() => (n.add({ ...ORIGINAL, block: 101 }), n.advance()), 20), H(1)));
    await sendTx(d.io, TARGET);
    expect(d.state()).toEqual({ kind: "done", hash: H(1) });
  });
});

/** What the person did in the wallet, and what the card must make of it. */
const REPLACED: Array<{ what: string; by: NodeTx; end: TxSend }> = [
  { what: "sped up", by: { ...ORIGINAL, hash: H(9) }, end: { kind: "done", hash: H(9) } },
  { what: "cancelled", by: { ...ORIGINAL, hash: H(9), to: BUYER, input: "0x" }, end: { kind: "error", message: "Another transaction from your wallet took its place, so the settlement was not sent. You can send it again." } },
  { what: "sped up and reverted", by: { ...ORIGINAL, hash: H(9), status: "0x0" }, end: { kind: "error", hash: H(9), message: "The settlement transaction reverted." } },
];

describe("replaced in the wallet", () => {
  for (const { what, by, end } of REPLACED) {
    it(`${what} while it is waited for`, async () => {
      const n = node({ nonce: 7 });
      const d = driver(n, () => (n.add(ORIGINAL), setTimeout(() => (n.drop(H(1)), n.add({ ...by, block: 101 }), n.advance()), 20), H(1)));
      await sendTx(d.io, TARGET);
      expect(d.state()).toEqual(end);
    });

    for (const knows of [false, true]) {
      it(`${what} after the first wait ended, on a node that ${knows ? "can" : "cannot"} look a nonce up`, async () => {
        const n = node({ nonce: 7, knows });
        const d = driver(n, () => (n.add(ORIGINAL), H(1)));
        await sendTx(d.io, TARGET);
        expect(d.state()).toMatchObject({ kind: "unconfirmed", hash: H(1), slot: { from: BUYER, nonce: 7, since: 100n } });
        // Mined some blocks ago by now, and the node has forgotten the first one.
        n.drop(H(1));
        n.advance(30);
        n.add({ ...ORIGINAL, hash: H(8), from: A(0xaa), block: 120 });
        n.add({ ...ORIGINAL, hash: H(7), nonce: 8, block: 120 });
        n.add({ ...by, block: 120 });
        await readReceiptAgain(d.io, TARGET);
        expect(d.state()).toEqual(end);
        expect(d.sent).toHaveLength(1);
        expect(d.dones).toEqual(end.kind === "done" ? [H(9)] : []);
      });
    }
  }

  it("says nothing while the nonce is unused, or where it was used cannot be read", async () => {
    const n = node({ nonce: 7 });
    const d = driver(n, () => (n.add(ORIGINAL), H(1)));
    await sendTx(d.io, TARGET);
    n.drop(H(1));
    n.advance(5);
    await readReceiptAgain(d.io, TARGET);
    expect(d.state()).toMatchObject({ kind: "unconfirmed", hash: H(1) });
    // Mined, but this node has no earlier state.
    n.advance(5);
    n.add({ ...ORIGINAL, hash: H(9), block: 108 });
    const count = n.client.getTransactionCount;
    n.client.getTransactionCount = async (a) => {
      if (a.blockNumber !== BigInt(n.head())) throw new Error("missing trie node");
      return count(a);
    };
    await readReceiptAgain(d.io, TARGET);
    expect(d.state()).toMatchObject({ kind: "unconfirmed", hash: H(1) });
    expect(d.sent).toHaveLength(1);
  });

  it("is found without any earlier state where the node can look a nonce up", async () => {
    const n = node({ nonce: 7, knows: true });
    const d = driver(n, () => (n.add(ORIGINAL), H(1)));
    await sendTx(d.io, TARGET);
    n.drop(H(1));
    n.advance(30);
    n.add({ ...ORIGINAL, hash: H(9), block: 120 });
    n.client.getTransactionCount = async () => {
      throw new Error("missing trie node");
    };
    await readReceiptAgain(d.io, TARGET);
    expect(d.state()).toEqual({ kind: "done", hash: H(9) });
  });

  it("without a slot, still reads its own receipt later", async () => {
    const n = node({ nonce: 7 });
    const d = driver(n, () => H(1));
    await sendTx(d.io, TARGET);
    expect(d.state()).toMatchObject({ kind: "unconfirmed", slot: null });
    n.add({ ...ORIGINAL, block: 101 });
    n.advance();
    await readReceiptAgain(d.io, TARGET);
    expect(d.state()).toEqual({ kind: "done", hash: H(1) });
  });
});
