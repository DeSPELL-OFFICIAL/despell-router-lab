/*
  The relay's gate. Only the app's server calls it.

  - Every request carries `Authorization: Bearer <shared secret>`. Both values
    are hashed to the same length and compared in constant time (the length
    does not leak either). Missing or wrong: 401, and HSP is not called. The
    header is Authorization because front proxies mask that header when they
    log request headers.
  - Authenticated requests above the per-minute limit get 429. The relay is one
    process on one machine, so the window lives in memory.
*/

import { createHash, timingSafeEqual } from "node:crypto";

export const RELAY_SECRET_MIN_LENGTH = 32;

/** The Bearer token of an Authorization header, or null (another shape, or several headers). */
export function bearerTokenOf(header: unknown): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer ([^\s]+)$/iu.exec(header);
  return match ? match[1]! : null;
}

export function relayKeyMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) return false;
  const left = createHash("sha256").update(provided, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

export type MinuteLimiter = {
  take(nowMs?: number): { ok: true } | { ok: false; retryAfterSec: number };
};

/** A sliding 60-second window. Past `limit`, a request waits until the oldest accepted one leaves the window. */
export function createMinuteLimiter(limit: number, clock: () => number = Date.now): MinuteLimiter {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("rate limit must be a positive integer");
  const accepted: number[] = [];
  return {
    take(nowMs = clock()) {
      while (accepted.length > 0 && nowMs - accepted[0]! >= 60_000) accepted.shift();
      if (accepted.length >= limit) {
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((accepted[0]! + 60_000 - nowMs) / 1000)) };
      }
      accepted.push(nowMs);
      return { ok: true };
    },
  };
}
