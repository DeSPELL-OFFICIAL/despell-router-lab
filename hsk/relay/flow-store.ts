/*
  The relay's ledger on disk: one record per HSP order (flow), and the keys that
  make each HSP payment register at most one escrow order.

  The escrow cannot tell whose tokens arrived. If the registrar registered the
  same HSP payment twice, the second order would spend someone else's later
  payment. The contract only refuses a second open of the same (order id,
  buyer) pair, so keeping one register per HSP payment is this ledger's job:

  - each payment reference (flow id, payment request id, payment tx hash) is a
    key; a key another flow already holds stops the register;
  - the register arguments are pinned on disk before the transaction is sent,
    and a resend uses only those, so the contract refuses a second open;
  - a ledger file that cannot be read stops the relay rather than starting
    empty (an empty ledger could register a payment again).

  Writes go to a temporary file, fsync, rename, then fsync the folder, so a
  crash leaves either the old or the new file.
*/

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isFlowId } from "../src/hsp.ts";
import type { RouterPromiseJson } from "../src/promise.ts";
import type { PaymentPhase } from "./payment-status.ts";
import type { PaymentProtocol } from "./hsp-tools.ts";

/**
  `submitting` is written before `submit_payment` is called. A flow in it, in `submitted` or in `submit-uncertain`
  takes no new prepare (a sent payment is never overwritten). After a restart a leftover `submitting` counts as an
  uncertain submit and is queried.
*/
export type FlowStage = "created" | "prepared" | "quote-expired" | "finalized" | "submitting" | "submitted" | "submit-uncertain";

export type RegisterState = "pending" | "sent" | "confirmed" | "failed" | "refused";

export type FlowRecord = {
  flowId: string;
  paymentRequestId: string;
  paymentUrl: string | null;
  cartId: string;
  orderId: string;
  merchantName: string;
  payTo: string;
  network: string;
  chainId: number;
  tokenAddress: string;
  decimals: number;
  protocol: PaymentProtocol;
  coin: string;
  priceUsd: string;
  promise: RouterPromiseJson;
  promiseHash: string;
  promiseSignature: string;
  routerAddress: string;
  createdAt: number;
  stage: FlowStage;
  prepared: {
    payer: string;
    tokenTotalRaw: string;
    quoteExpiresAt: string;
    eip712: unknown;
    paymentPayload: unknown;
    paymentMandateContents: unknown;
    cartHash: string;
    preparedAt: number;
  } | null;
  finalized: { paymentMandateJson: unknown; finalizedAt: number } | null;
  submittedAt: number | null;
  payment: {
    status: string | null;
    phase: PaymentPhase;
    attributionVerified: boolean | null;
    txHash: string | null;
    payer: string | null;
    payTo: string | null;
    tokenAddress: string | null;
    statusReason: string | null;
    lastQueryAt: number;
  } | null;
  register: {
    state: RegisterState;
    orderId: string;
    buyer: string;
    seller: string;
    amount: string;
    promiseHash: string;
    deadline: string;
    paymentTx: string;
    txHash: string | null;
    blockNumber: string | null;
    reason: string | null;
    updatedAt: number;
  } | null;
};

type StoreFile = { version: 1; flows: Record<string, FlowRecord>; registerKeys: Record<string, string> };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type FlowStore = {
  get(flowId: string): FlowRecord | null;
  list(): FlowRecord[];
  put(record: FlowRecord): void;
  /** Takes these payment reference keys for this flow. If another flow holds any of them, takes none. */
  claimRegisterKeys(flowId: string, keys: readonly string[]): { ok: true } | { ok: false; key: string; heldBy: string };
  registerKeyHolder(key: string): string | null;
  /** Drops these flows in one write. A flow that holds a register key is kept. Returns how many were dropped. */
  remove(flowIds: readonly string[]): number;
};

export function registerKeysFor(input: { flowId: string; paymentRequestId: string; paymentTx: string | null }): string[] {
  const keys = [`flow:${input.flowId}`, `payment_request:${input.paymentRequestId}`];
  if (input.paymentTx) keys.push(`payment_tx:${input.paymentTx.toLowerCase()}`);
  return keys;
}

function writeDurably(path: string, text: string): void {
  const temp = `${path}.tmp-${process.pid}`;
  const fd = openSync(temp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const dirFd = openSync(join(path, ".."), "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

export const LEDGER_FILE = "flows.json";

export function openFlowStore(dir: string): FlowStore {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, LEDGER_FILE);
  // Maps, not plain objects: names like __proto__ or constructor are never read as built-in properties.
  const flows = new Map<string, FlowRecord>();
  const registerKeys = new Map<string, string>();
  if (existsSync(path)) {
    const refuse = (why: string) => new Error(`ledger ${path} ${why}; refusing to start with an empty register ledger`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw refuse("is not readable JSON");
    }
    if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.flows) || !isPlainObject(parsed.registerKeys)) {
      throw refuse("has an unknown shape");
    }
    for (const [id, record] of Object.entries(parsed.flows)) {
      if (!isFlowId(id) || !isPlainObject(record) || record.flowId !== id) throw refuse("has a broken flow entry");
      flows.set(id, record as unknown as FlowRecord);
    }
    for (const [key, holder] of Object.entries(parsed.registerKeys)) {
      if (typeof holder !== "string" || !flows.has(holder)) throw refuse("has a register key held by an unknown flow");
      registerKeys.set(key, holder);
    }
  }
  const save = () => {
    const file: StoreFile = { version: 1, flows: Object.fromEntries(flows), registerKeys: Object.fromEntries(registerKeys) };
    writeDurably(path, `${JSON.stringify(file, null, 1)}\n`);
  };

  return {
    get(flowId) {
      if (!isFlowId(flowId)) return null;
      const record = flows.get(flowId);
      return record ? structuredClone(record) : null;
    },
    list() {
      return [...flows.values()].map((record) => structuredClone(record));
    },
    // A failed write leaves memory as it was, so memory never runs ahead of the file.
    put(record) {
      if (!isFlowId(record.flowId)) throw new Error("invalid flow id");
      const before = flows.get(record.flowId);
      flows.set(record.flowId, structuredClone(record));
      try {
        save();
      } catch (error) {
        if (before) flows.set(record.flowId, before);
        else flows.delete(record.flowId);
        throw error;
      }
    },
    claimRegisterKeys(flowId, keys) {
      for (const key of keys) {
        const holder = registerKeys.get(key);
        if (holder !== undefined && holder !== flowId) return { ok: false, key, heldBy: holder };
      }
      const added = keys.filter((key) => registerKeys.get(key) !== flowId);
      if (added.length === 0) return { ok: true };
      for (const key of added) registerKeys.set(key, flowId);
      try {
        save();
      } catch (error) {
        for (const key of added) registerKeys.delete(key);
        throw error;
      }
      return { ok: true };
    },
    registerKeyHolder(key) {
      return registerKeys.get(key) ?? null;
    },
    remove(flowIds) {
      const holders = new Set(registerKeys.values());
      const dropped = new Map<string, FlowRecord>();
      for (const id of flowIds) {
        const record = flows.get(id);
        if (record && !holders.has(id)) dropped.set(id, record);
      }
      if (dropped.size === 0) return 0;
      for (const id of dropped.keys()) flows.delete(id);
      try {
        save();
      } catch (error) {
        for (const [id, record] of dropped) flows.set(id, record);
        throw error;
      }
      return dropped.size;
    },
  };
}
