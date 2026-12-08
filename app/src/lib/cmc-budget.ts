/*
  How many LI.FI route quotes this server process may still ask for.

  Ranking one stock asks LI.FI for one quote per wrapper (13 for NVIDIA). LI.FI
  allows 75 quotes per two hours without a key, and 100 a minute with one, and
  every stock a visitor picks is a new measurement. So a measurement only
  starts when its quotes fit (`fits`), and every request actually sent to
  LI.FI, a retry included, takes one (`take`); a request that does not fit is
  not sent. Fixed window, per process: on serverless each instance keeps its
  own count.
*/

export type QuoteBudget = {
  /** Whether `n` more quotes fit in this window. Takes nothing. */
  fits(n: number): boolean;
  /** Takes `n` quotes; false (and nothing taken) when they do not fit in this window. */
  take(n: number): boolean;
  /** When the current window ends, as epoch milliseconds. */
  opensAt(): number;
  /**
   * Gives back `n` taken in the window that ends at `windowEnd` (what `opensAt()` said right after taking them).
   * Once that window is over nothing is given back: the new window never had them.
   */
  giveBack(n: number, windowEnd: number): void;
};

export function createQuoteBudget(limit: number, windowMs: number, now: () => number = Date.now): QuoteBudget {
  let windowStart = now();
  let used = 0;
  const roll = () => {
    const t = now();
    if (t - windowStart >= windowMs) {
      windowStart = t;
      used = 0;
    }
  };
  const count = (n: number) => {
    if (!Number.isInteger(n) || n < 0) throw new Error(`quote count must be a whole number of 0 or more, got ${n}`);
    roll();
  };
  const check = (n: number) => {
    count(n);
    return used + n <= limit;
  };
  return {
    fits: check,
    take(n) {
      if (!check(n)) return false;
      used += n;
      return true;
    },
    opensAt() {
      roll();
      return windowStart + windowMs;
    },
    giveBack(n, windowEnd) {
      count(n);
      if (windowStart + windowMs === windowEnd) used = Math.max(0, used - n);
    },
  };
}
