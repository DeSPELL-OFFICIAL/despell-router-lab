/*
  How many LI.FI route quotes this server process may still ask for.

  Ranking one stock asks LI.FI for one quote per wrapper (13 for NVIDIA). LI.FI
  allows 75 quotes per two hours without a key, and 100 a minute with one, and
  every stock a visitor picks is a new measurement. So a measurement first
  reserves all its quotes here; when they do not fit, the stock is not measured
  and the page says when it can be. Fixed window, per process: on serverless
  each instance keeps its own count.
*/

export type QuoteBudget = {
  /** Reserves `n` quotes; false (and nothing reserved) when they do not fit in this window. */
  take(n: number): boolean;
  /** When the current window ends, as epoch milliseconds. */
  opensAt(): number;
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
  return {
    take(n) {
      if (!Number.isInteger(n) || n < 0) throw new Error(`quote count must be a whole number of 0 or more, got ${n}`);
      roll();
      if (used + n > limit) return false;
      used += n;
      return true;
    },
    opensAt() {
      roll();
      return windowStart + windowMs;
    },
  };
}
