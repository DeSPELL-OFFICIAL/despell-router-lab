import { isHash, type Hex } from "viem";
import type { SignCardProps } from "@/components/sign-card/sign-card";
import { fmtEth, fmtFee, fmtUsdc } from "@/lib/swap/format";
import type { ContestGate } from "@/lib/swap/view";
import { BOARD_MAX_AGE_MS, isOpenPool, poolName, usdcPerEth, type Board, type Pool } from "./board";
import { checkFor, commonDetail, costOf, simulationState, statusPill, toYou, type CheckParts, type Prepared, type Shared } from "./card";
import { buildFeePlan, buildLiquidityPlan, buildOpenPlan, buildTestPlan, buildWithdrawPlan, decodeOwnerPlan, LIQUIDITY_ETH, WITHDRAW_SLIPPAGE_BPS, withdrawMin, type OwnPosition } from "./owner-plan";
import { sqrtPriceAtTick } from "./ticks";
import { FAIR_FEE, HIGH_FEE, type Now, type StepId } from "./owner";
import { leastBack, type AmountPair, type Facts, type FeeFacts, type LiquidityFacts, type OpenFacts, type Plan, type TestFacts, type WithdrawFacts } from "./plan";
import { CHAIN_NAME, type Platform } from "./platform";
import { notEnoughEth, type Problem } from "./problems";
import type { Params } from "./reads";
import type { Wallet } from "./swap-plan";

/* The owner's cards: which transaction the step asks for, and what its card says. Pure. */

export type OwnerFactsUnion = OpenFacts | FeeFacts | LiquidityFacts | TestFacts | WithdrawFacts;
export type OwnerPlan = Plan<OwnerFactsUnion>;

/** What the owner is asked to sign at a step. "withdraw" is the one they can choose at any time. */
export type OwnerAction = { do: "open" } | { do: "liquidity" } | { do: "fee"; fee: number } | { do: "test" } | { do: "withdraw"; tokenIds: readonly bigint[] };

export function actionFor(now: Now): OwnerAction | null {
  if (now.kind !== "step" || now.wait) return null;
  return actionOfStep(now.step);
}

/** The action a signed plan was for, so its result stays on screen after the path has moved on. */
export function actionOfFacts(facts: Facts): OwnerAction | null {
  switch (facts.action) {
    case "open":
    case "liquidity":
    case "test":
      return { do: facts.action };
    case "fee":
      return { do: "fee", fee: facts.fee };
    case "withdraw":
      return { do: "withdraw", tokenIds: facts.tokenIds };
    case "swap":
      return null;
  }
}

export function actionOfStep(step: StepId): OwnerAction | null {
  switch (step) {
    case "open":
      return { do: "open" };
    case "liquidity":
      return { do: "liquidity" };
    case "first-test":
    case "retest":
      return { do: "test" };
    case "raise":
      return { do: "fee", fee: HIGH_FEE };
    case "restore":
      return { do: "fee", fee: FAIR_FEE };
    case "mark":
    case "refuse":
      return null;
  }
}

const bothText = (a: AmountPair) => `${fmtEth(a.eth)} ETH and ${fmtUsdc(a.usdc)} USDC`;
/** Short, as the swap card's: the note does not wrap. A coin with no minimum is left out. */
const minNote = (a: AmountPair) => {
  const parts = [a.eth > 0n ? `${fmtEth(a.eth)} ETH` : null, a.usdc > 0n ? `${fmtUsdc(a.usdc)} USDC` : null].filter(Boolean);
  return parts.length ? `min ${parts.join(" + ")}` : "everything in it";
};

/** The first pool on the hook, whose price a new pool starts at. */
export const priceSource = (board: Board | null): Pool | null => board?.pools.find((p) => p.index === 0) ?? null;

/** Where the hook's first pool starts: tick -202230, about 1650.83 USDC per ETH (reactive/platform-interface.md). */
export const FIRST_START = sqrtPriceAtTick(-202_230);

/**
 * The price a new pool starts at: the first pool's, or FIRST_START while the hook has no pool at all. Null when there
 * is a first pool but its price could not be read: nothing is guessed then.
 */
export function startPrice(board: Board | null): { sqrtPriceX96: bigint; copied: boolean } | null {
  if (!board) return null;
  if (board.total === 0) return { sqrtPriceX96: FIRST_START, copied: false };
  const first = priceSource(board);
  return first && first.sqrtPriceX96 > 0n ? { sqrtPriceX96: first.sqrtPriceX96, copied: true } : null;
}

/** `positions`: the visitor's, needed only to take liquidity out. */
export function buildOwnerPlan(platform: Platform, account: `0x${string}`, action: OwnerAction, pool: Pool | null, at: { board: Board; params: Params; positions?: readonly OwnPosition[] }, nowSec: number): OwnerPlan {
  switch (action.do) {
    case "open": {
      const start = startPrice(at.board);
      if (!start) throw new Error("the starting price could not be read from the first pool");
      return buildOpenPlan(platform, account, { sqrtPriceX96: start.sqrtPriceX96, fee: FAIR_FEE, watchFee: at.params.watchFee }, nowSec);
    }
    case "liquidity":
      return buildLiquidityPlan(account, needPool(pool), LIQUIDITY_ETH, nowSec);
    case "fee":
      return buildFeePlan(platform, account, needPool(pool), action.fee, at.params.watchFee, nowSec);
    case "test":
      return buildTestPlan(platform, account, needPool(pool).id, nowSec);
    case "withdraw": {
      const { id: poolId, sqrtPriceX96 } = needPool(pool);
      const closing = action.tokenIds.map((id) => {
        const held = at.positions?.find((x) => x.id === id);
        if (!held) throw new Error(`position ${id} was not read`);
        return { id, min: withdrawMin(held, sqrtPriceX96) };
      });
      return buildWithdrawPlan(account, poolId, closing, nowSec);
    }
  }
}

function needPool(pool: Pool | null): Pool {
  if (!pool) throw new Error("no pool");
  return pool;
}

/** A coin the wallet lacks for this action, before simulating it. */
export function ownerLacks(action: OwnerAction, wallet: Wallet | null, params: Params | null): Problem | null {
  if (!wallet) return null;
  const sends = action.do === "liquidity" ? LIQUIDITY_ETH : action.do === "open" || action.do === "fee" ? (params?.watchFee ?? 0n) : 0n;
  if (wallet.eth > sends) return null;
  return notEnoughEth(fmtEth(wallet.eth), fmtEth(sends + 20_000_000_000_000n));
}

export type OwnerState = Omit<Shared, "prepared"> & {
  platform: Platform;
  board: Board | null;
  params: Params | null;
  action: OwnerAction;
  pool: Pool | null;
  prepared: Prepared<OwnerFactsUnion> | null;
};

export type OwnerCardModel = Pick<SignCardProps, "title" | "scope" | "sends" | "receives" | "route" | "cost" | "check" | "signLabel"> & {
  status: { text: string; accent: boolean };
  simulation: NonNullable<SignCardProps["sign"]>["simulation"];
};

const price = (sqrtPriceX96: bigint) => {
  const p = usdcPerEth(sqrtPriceX96);
  return p === null ? "—" : `${p.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC per ETH`;
};

/**
 * The pool the card is about: the plan's, once there is one. A signed card (done, reverted) stays on screen while the
 * visitor may choose another pool, and it still names the pool it was signed for. Before a plan, the chosen pool.
 */
function cardPool(s: Pick<OwnerState, "board" | "pool" | "prepared">): Pool | null {
  const facts = s.prepared?.plan.facts;
  if (!facts || !("poolId" in facts)) return s.pool;
  if (s.pool?.id === facts.poolId) return s.pool;
  return s.board?.pools.find((p) => p.id === facts.poolId) ?? null;
}

type Words = { title: string; sign: string; ok: string; sends: SignCardProps["sends"]; receives: SignCardProps["receives"]; routeNote?: string };

function wordsFor(s: OwnerState, pool: Pool | null): Words {
  const { action, params } = s;
  const name = pool ? poolName(pool.index) : "your pool";
  const fee = params ? fmtEth(params.watchFee) : "…";
  const watch: SignCardProps["sends"] = { amount: `-${fee}`, token: "ETH", note: "watch fee, to WatchTank" };
  switch (action.do) {
    case "open": {
      const from = startPrice(s.board);
      const start = from ? usdcPerEth(from.sqrtPriceX96) : null;
      // Route notes do not wrap: kept short enough for a phone. The full price is in the details.
      const routeNote = start === null ? "no starting price" : `start ${start.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC/ETH`;
      return { title: "Open your pool", sign: "Open the pool", ok: `· OpenFeeHook · watch fee ${fee} ETH · yours`, sends: watch, receives: { amount: "ETH/USDC pool", token: "", note: "yours, starts Narrowed" }, routeNote };
    }
    case "fee":
      return {
        title: `Set ${name}'s fee to ${fmtFee(action.fee)}`,
        sign: `Set the fee to ${fmtFee(action.fee)}`,
        ok: `· OpenFeeHook · ${name} · watch fee ${fee} ETH`,
        sends: watch,
        receives: { amount: `Fee ${fmtFee(action.fee)}`, token: "", note: pool ? `now ${fmtFee(pool.lpFee)}` : undefined },
      };
    case "liquidity":
      return {
        title: `Add liquidity to ${name}`,
        sign: "Add liquidity",
        ok: `· PositionManager · ${name} · the position is yours`,
        sends: { amount: `-${fmtEth(LIQUIDITY_ETH)}`, token: "ETH", note: "at most" },
        receives: { amount: "Position", token: "", note: "yours to take out at any time" },
      };
    case "test":
      return {
        title: `Test ${name}`,
        sign: "Run the test",
        ok: `· PoolTester · ${name} · the test passes on this block`,
        sends: { amount: "0", token: "ETH", note: "network fee only" },
        receives: { amount: `${name} opens`, token: "", note: "if the trial passes" },
        routeNote: params ? `trial ${fmtUsdc(params.trialUsdc)} USDC` : undefined,
      };
    case "withdraw": {
      const sim = s.prepared?.sim;
      const got = sim?.ok ? [sim.ethDelta > 0n ? `${fmtEth(sim.ethDelta)} ETH` : null, sim.usdcDelta > 0n ? `${fmtUsdc(sim.usdcDelta)} USDC` : null].filter(Boolean).join(" and ") : null;
      const facts = s.prepared?.plan.facts;
      const min = facts?.action === "withdraw" ? leastBack(facts) : null;
      return {
        title: `Take ${name}'s liquidity out`,
        sign: "Take it out",
        ok: `· PositionManager · ${name} · ${s.prepared ? toYou(s.prepared.plan.account) : "to you"}`,
        sends: { amount: action.tokenIds.length === 1 ? "1 position" : `${action.tokenIds.length} positions`, token: "" },
        receives: got ? { amount: got, token: "", note: min ? minNote(min) : "everything in it" } : undefined,
      };
    }
  }
}

export function ownerCard(s: OwnerState): OwnerCardModel {
  const on = cardPool(s);
  const w = wordsFor(s, on);
  const parts = (): CheckParts => {
    const prepared = s.prepared!;
    const d = decodeOwnerPlan(s.platform, prepared.plan);
    const { facts } = prepared.plan;
    const pool = "poolId" in facts ? ([["Pool", `${on ? `${poolName(on.index)} ` : ""}${facts.poolId}`]] as const) : ([] as const);
    return {
      ok: { title: "Checked", items: w.ok },
      detail: [
        ["Contract", `${d.contract} ${d.to}`],
        ...d.lines,
        ...pool,
        ["Sends", `${fmtEth(d.sendsEth)} ETH`],
        ...(facts.action === "open"
          ? ([["Starting price", `${price(facts.sqrtPriceX96)}${startPrice(s.board)?.copied === false ? " · no pool to copy yet: the platform's first price" : " · the first pool's"}`], ["Starting fee", fmtFee(facts.fee)]] as const)
          : []),
        ...(facts.action === "fee" ? ([["Fee", `${fmtFee(facts.oldFee)} → ${fmtFee(facts.fee)}`]] as const) : []),
        ...(facts.action === "test" && s.params
          ? ([["Passes if", `a ${fmtUsdc(s.params.trialUsdc)} USDC trial loses at most ${s.params.maxLossBps / 100}%, and the fee is at most ${fmtFee(s.params.maxFee)}`]] as const)
          : []),
        ...(facts.action === "liquidity" ? ([["Range", `ticks ${facts.tickLower} to ${facts.tickUpper}, above the price: ETH only`]] as const) : []),
        ...(facts.action === "withdraw"
          ? ([
              ["Positions", facts.tokenIds.join(", ")],
              ["You get at least", `${bothText(leastBack(facts))}: the principal at this price, less ${WITHDRAW_SLIPPAGE_BPS / 100}%`],
            ] as const)
          : []),
        ...(d.recipient ? ([["Recipient", d.recipient]] as const) : []),
        ...commonDetail(prepared, facts.action === "liquidity" || facts.action === "withdraw"),
      ],
    };
  };
  return {
    title: w.title,
    scope: `· ${CHAIN_NAME}`,
    status: statusPill(s.phase, "Ready to check"),
    sends: w.sends,
    receives: w.receives,
    route: { label: on ? `${poolName(on.index)} · ${isOpenPool(on) ? "Open" : "Narrowed"}` : "New pool on OpenFeeHook", note: w.routeNote },
    cost: costOf(s.prepared),
    check: checkFor(s, parts),
    signLabel: w.sign,
    simulation: simulationState(s),
  };
}

/** The owner's cards need a fresh board too, but not a route: no pools yet and every pool narrowed are fine here. */
export function ownerGate(board: Board | null, failing: boolean, nowMs: number, signing = false): ContestGate {
  if (!board) return failing ? { state: "hold", title: "Could not read the pools", items: "· the page tries again every 2 seconds" } : { state: "pending", label: "the pools" };
  if (failing || (!signing && nowMs - board.receivedAt > BOARD_MAX_AGE_MS)) return { state: "pending", label: "a fresh read of the pools" };
  return { state: "ok" };
}

/** The chain's clock now: the board's block time, moved on by this browser's clock since it arrived. */
export const chainNow = (board: Board | null, nowMs: number) => (board ? board.timestamp + Math.max(0, Math.floor((nowMs - board.receivedAt) / 1000)) : 0);

/**
 * What this browser stores when the visitor moves past the refused swap: the hook's change number then, and the hash of
 * the swap when they sent it ("<change>" or "<change> <hash>"). A record without a hash: they stopped at the simulation.
 */
export function refusalRecord(change: number, hash: Hex | null): string {
  return hash ? `${change} ${hash}` : String(change);
}

function readRecord(seenAt: string | null): { change: number; hash: Hex | null } | null {
  if (seenAt === null) return null;
  const [change, hash] = seenAt.split(" ");
  const n = Number(change);
  if (!change || !Number.isFinite(n)) return null;
  return { change: n, hash: hash && isHash(hash) ? hash : null };
}

/**
 * Whether the visitor has seen a swap refused through the mark of the raise they are on. `seenAt` is the record stored
 * when they saw it; while the fee is still high the raise is the newest change, after the restore the one before it.
 */
export function refusalSeen(pool: Pool | null, feeCap: number, seenAt: string | null): boolean {
  const r = readRecord(seenAt);
  if (!pool || !r) return false;
  const raise = pool.lpFee > feeCap ? pool.change : pool.change - 1;
  return r.change >= raise;
}

/** The swap the visitor sent to be refused through that raise's mark, when this browser stored one. */
export function refusalHash(pool: Pool | null, feeCap: number, seenAt: string | null): Hex | null {
  return refusalSeen(pool, feeCap, seenAt) ? (readRecord(seenAt)?.hash ?? null) : null;
}

/**
 * The finished card's sentence, saying of the refused swap only what the chain showed: refused once the swap's receipt
 * reads reverted, "sent, not confirmed" while it has not been read, refused in simulation when nothing was sent. With
 * no record in this browser the swap is left out: a reverted swap leaves no log to find it by.
 * `receipt`: the status read from the chain for the stored hash; null while not read.
 */
export function finishedLine(seen: boolean, hash: Hex | null, receipt: "success" | "reverted" | null): string {
  const swap = !seen
    ? null
    : hash === null
      ? "refused a swap in simulation (nothing was sent)"
      : receipt === "reverted"
        ? "refused a swap on chain"
        : receipt === "success"
          ? "let through a swap sent to it"
          : "had a swap sent to it (sent, not confirmed: its receipt has not been read)";
  return `It was marked when its fee jumped, ${swap ? `${swap}, ` : ""}stayed marked when the fee went back, and opened again only after the test passed.`;
}
