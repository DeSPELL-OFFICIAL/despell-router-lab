import { BASE_CAP_RAW } from "@despell-lab/xlayer/src/patrol/live.ts";
import { maxCapFor, OPEN_MAX_HIDDEN_LOSS_BPS, poolCapRaw, ROUND_TRIP_LOSS_ABSOLUTE_BPS, STALE_AFTER_MS } from "@despell-lab/xlayer/src/measure.ts";
import type { PoolChange } from "@despell-lab/xlayer/src/patrol/diff.ts";
import { CHANGE_KINDS } from "@despell-lab/xlayer/src/rule.ts";
import { fmtUsdc, short } from "@/lib/swap/format";
import type { LivePool, LiveReading } from "./live-judgment";

/*
  Where each of the 27 input pins came from in one live reading, keyed by the
  pin row's name (pins.ts), for the live pins page. Said in the reading's own
  numbers, so a pin can be checked against what was read.
*/

/** A change's value for a table cell: addresses and hashes cut to 0x1234…abcd (the reading's facts keep them whole). */
const brief = (value: string | null) => (value === null ? "—" : value.replace(/0x[0-9a-fA-F]{40,}/gu, (hex) => short(hex as `0x${string}`)));

const utc = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").slice(0, 16)} UTC`;

/**
 * A raised change's before → after, for the page. `stale` carries the card's time and now as milliseconds; they are
 * shown as UTC times. Everything else as `brief`.
 */
export function changeText(change: PoolChange): string {
  const value = (v: string | null) => (change.kind === "stale" && v !== null && /^\d{10,}$/u.test(v) ? utc(Number(v)) : brief(v));
  return `${value(change.before)} → ${value(change.after)}`;
}

const age = (ms: number) => {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  const text = minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
  return ms >= 0 ? `${text} ago` : `${text} ahead`;
};

export function liveReasons(pool: LivePool, reading: LiveReading): Readonly<Record<string, string>> {
  const { card } = pool;
  const { step, nowMs, amountRaw } = reading;
  const n = step.numbers;
  const raised = new Map(step.changes.map((c) => [c.kind, c]));
  const reasons: Record<string, string> = {
    stage: `the card's stage, ${card.trust} (card read at block ${card.checkedBlock})`,
    operator_blocked: step.input.operatorBlocked
      ? "the pool, a token or the code family is in operator-blocks.json"
      : "neither the pool, its tokens nor its code family is in operator-blocks.json",
    decision: "none: no AI team on this side; the stage moves by the reflex only",
    full_review: "0 on this side (no AI team)",
    admin_handle_restrict: "0 on this side (no AI team)",
    token_permissions_clear: "0: token powers are not read here, and unread is not clear",
    family: `${card.family} (the card)`,
    loss_under_reflex_line:
      n.opening.lossBps === null ? "not all three round trips measured" : `worst of three round trips ${n.opening.lossBps}bp, line ${ROUND_TRIP_LOSS_ABSOLUTE_BPS}bp`,
    hidden_loss_within_open_limit:
      n.hiddenLossBps === null
        ? "loss or the pool's fee share not measured"
        : `${n.opening.lossBps}bp − fee share ${n.roundTripFeeBps}bp = ${n.hiddenLossBps}bp, limit ${OPEN_MAX_HIDDEN_LOSS_BPS}bp`,
    sell_not_reverted:
      n.opening.sellReverted === null ? "the sell was not measured on all three sizes" : n.opening.sellReverted ? "a sell reverted" : "all three sells went through",
    code_hash_matches:
      n.codeHashMatches === null
        ? "a fingerprint was not read"
        : n.codeHashMatches
          ? "pool, token and implementation code as on the card"
          : "a fingerprint differs from the card",
    card_fresh: `card checked ${age(nowMs - card.checkedAtMs)}; fresh for ${STALE_AFTER_MS / 3_600_000} h`,
    amount_within_cap: (() => {
      const multiplier = Math.min(card.capMultiplier, maxCapFor(card.trust, card.origin));
      return `${fmtUsdc(amountRaw)} USD₮0 against a cap of ${fmtUsdc(poolCapRaw(BASE_CAP_RAW, multiplier))} (${fmtUsdc(BASE_CAP_RAW)} × ${multiplier})`;
    })(),
  };
  for (const kind of CHANGE_KINDS) {
    const change = raised.get(kind);
    reasons[kind] = change ? changeText(change) : "not raised";
  }
  return reasons;
}
