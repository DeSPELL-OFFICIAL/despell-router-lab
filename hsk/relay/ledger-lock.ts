/*
  One relay per ledger folder.

  Two relays on one folder would each keep their own copy of the ledger and
  could register the same HSP payment for two flows. The lock is an exclusive
  SQLite transaction on a file in the folder (node:sqlite), which rests on the
  operating system's file locks: they end with the process, however it ends,
  so there is never a stale lock to judge or remove by hand. The folder must be
  on a local disk.
*/

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LOCK_FILE = "relay.lock.db";

/** SQLITE_BUSY: another connection holds the file. */
const SQLITE_BUSY = 5;

export type LedgerLock = { release(): void };

/** Takes the folder, or returns null when another relay holds it. Any other failure throws. Keep the result referenced. */
export function acquireLedgerLock(dir: string): LedgerLock | null {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, LOCK_FILE), { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) return null;
    throw error;
  }
  return { release: () => db.close() };
}
