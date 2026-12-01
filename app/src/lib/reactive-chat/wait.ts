/*
  How long until an address may ask again, for the 429 the chat's gate gives
  (createChatGate in the /hsk chat's guard, which says only yes or no). That
  gate opens an address's minute at its first message taken; once it has
  taken `limit` in that minute, the minute began at the limit-th newest. So
  remembering the times taken is enough to say the seconds left.
*/

const MINUTE_MS = 60_000;
const MAX_ADDRESSES = 10_000;

export function createWaitClock(now: () => number = Date.now) {
  const taken = new Map<string, number[]>();
  const recent = (address: string, t: number) => (taken.get(address) ?? []).filter((x) => t - x < MINUTE_MS);
  return {
    /** The gate took a message from this address. */
    took(address: string, limit: number): void {
      const t = now();
      if (taken.size >= MAX_ADDRESSES) for (const [k, v] of taken) if (v.every((x) => t - x >= MINUTE_MS)) taken.delete(k);
      taken.set(address, [...recent(address, t), t].slice(-Math.max(1, limit)));
    },
    /** Whole seconds until the gate takes this address's next message; a minute when it is the whole chat that is full. */
    secondsLeft(address: string, limit: number): number {
      const t = now();
      const mine = recent(address, t);
      if (limit < 1 || mine.length < limit) return 60;
      return Math.max(1, Math.ceil((mine[mine.length - limit] + MINUTE_MS - t) / 1000));
    },
  };
}
