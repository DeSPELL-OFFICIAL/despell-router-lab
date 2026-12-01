import { fmtFee } from "@/lib/swap/format";

/*
  What PoolGuard's status numbers mean, and how old something is. A pool is
  swapped through only while it is open: anything else, and any value this
  file does not know, reads as not open.
*/

export const OPEN = 0;
export const SMALL_CAP = 1;
export const NARROWED = 2;
export const BLOCKED = 3;

export type StatusTone = "open" | "narrowed" | "blocked" | "unknown";

export function statusName(status: number | null): string {
  switch (status) {
    case null:
      return "Not read";
    case OPEN:
      return "Open";
    case SMALL_CAP:
      return "Small cap";
    case NARROWED:
      return "Narrowed";
    default:
      return "Blocked";
  }
}

export function statusTone(status: number | null): StatusTone {
  if (status === null) return "unknown";
  return status === OPEN ? "open" : status === SMALL_CAP || status === NARROWED ? "narrowed" : "blocked";
}

/** "12 s", "3 min", "5 h", "2 d". */
export function age(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 120) return `${s} s`;
  if (s < 2 * 3600) return `${Math.floor(s / 60)} min`;
  if (s < 2 * 86_400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86_400)} d`;
}

export const ago = (seconds: number) => `${age(seconds)} ago`;

export const feeChange = (oldFee: number, newFee: number) => `${fmtFee(oldFee)} → ${fmtFee(newFee)}`;
