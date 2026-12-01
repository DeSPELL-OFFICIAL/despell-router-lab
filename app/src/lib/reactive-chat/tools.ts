import { isAddressEqual, type Address, type Hex } from "viem";
import { bestQuote, isOpenPool, leftOutPools, poolName, poolsOf, sameId, stateLine, type Board, type Pool } from "@/lib/reactive/board";
import { feeText } from "@/lib/reactive/card";
import { ownerNow, STEP_TITLE, STEP_WHAT, OUTCOME_TEXT, type Now, type StepId } from "@/lib/reactive/owner";
import { UNISWAP, type Platform } from "@/lib/reactive/platform";
import { changeFor, passedOnce, type PoolTrace } from "@/lib/reactive/pool-trace";
import type { OwnerRead, Params } from "@/lib/reactive/reads";
import type { RevertVerdict } from "@/lib/reactive/revert";
import { NARROWED, SMALL_CAP, age, statusName } from "@/lib/reactive/status";
import { tookText, type Change } from "@/lib/reactive/trace";
import { parseUsdc } from "@/lib/reactive/swap-view";
import { fmtEth, fmtFee, fmtUsdc, short } from "@/lib/swap/format";

/*
  What the chat's tools do. Each one reads the chain (through `ChainReads`, so
  the tests hand in their own) and answers with sentences written here, from
  the values read: the model may repeat them, and every number it says must
  be one of them (numbers.ts). Two tools also name a card for the page to
  show: the swap card or the owner's path. A card names no transaction; the
  page builds and checks the bytes itself (swap-plan, owner-plan), and only
  the person signs.
*/

export const TOOL_NAMES = ["pools", "swap_card", "my_pool", "why_pool", "why_tx"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** What the page shows for a tool's answer. `amountIn`: USDC units, as a decimal string. */
export type Card = { kind: "swap"; amountIn: string } | { kind: "owner" };

/** The states the tool read, for the check on the model's words (claims.ts). A changed pool is closed until its mark lands. */
export type Facts = {
  pools: Record<string, "Open" | "Small cap" | "Narrowed" | "Blocked" | "Changed">;
  /** `reverted`: it reverted and why is not confirmed as the pool. */
  tx?: "cancelled" | "reverted" | "success" | "pending" | "other";
  test?: "passes" | "fails";
};

export type ToolResult = {
  tool: ToolName;
  ok: boolean;
  /** No Reactive network behind the marks: a local fork. */
  simulated: boolean;
  /** The answer in our words, from the chain's values. */
  say: string[];
  facts?: Facts;
  card?: Card;
};

export type TxRead =
  | { found: false }
  | {
      found: true;
      from: Address;
      to: Address | null;
      status: "success" | "reverted" | "pending";
      block: bigint | null;
      gasSpent: bigint | null;
      /** Why it reverted, replayed on the blocks around it (revert.ts); null when it did not revert. */
      verdict: RevertVerdict | null;
    };

/** The reads the tools need. */
export type ChainReads = {
  board: (amountIn: bigint) => Promise<Board>;
  params: () => Promise<Params>;
  owner: (pool: Pool, trialUsdc: bigint) => Promise<OwnerRead>;
  trace: (poolId: Hex) => Promise<PoolTrace>;
  tx: (hash: Hex, platform: Platform) => Promise<TxRead>;
};

export type ToolContext = {
  platform: Platform | null;
  /** The rehearsal's line when this build runs on a fork; null on the testnets. */
  rehearsal: string | null;
  reads: ChainReads;
  /** The connected wallet, as the page says; only used to find its pools. */
  account: Address | null;
  /** The newest transaction a card in this chat sent, as the page says; read again from the chain before use. */
  recentTx: Hex | null;
};

export const DEFAULT_USDC = 10_000_000n;
export const MAX_USDC = 100_000_000n;

const NOT_DEPLOYED = "The platform's contracts are not deployed on Base Sepolia yet, so there is nothing to read.";
const NOT_READ = "The chain did not answer just now. Ask again in a moment.";
const SIM_TOOK = "simulated: on this local fork a script writes the mark, there is no Reactive network";

const ok = (tool: ToolName, ctx: ToolContext, say: string[], facts: Facts, card?: Card): ToolResult => ({ tool, ok: true, simulated: ctx.rehearsal !== null, say, facts, ...(card ? { card } : {}) });

/** A pool's state as the answer may say it: open only where GuardedSwap would let a swap through. */
export function stateOf(pool: Pool): Facts["pools"][string] {
  if (isOpenPool(pool)) return pool.mark.status === SMALL_CAP ? "Small cap" : "Open";
  if (pool.mark.status < NARROWED) return "Changed";
  return pool.mark.status === NARROWED ? "Narrowed" : "Blocked";
}
const factsOf = (pools: readonly Pool[], more: Omit<Facts, "pools"> = {}): Facts => ({ pools: Object.fromEntries(pools.map((p) => [poolName(p.index), stateOf(p)])), ...more });
const none: Facts = { pools: {} };
const no = (tool: ToolName, ctx: ToolContext, say: string): ToolResult => ({ tool, ok: false, simulated: ctx.rehearsal !== null, say: [say] });

/** "Open", "Narrowed · 12 s ago", with the fee and what it pays. */
function poolLine(pool: Pool, board: Board): string {
  const pays = pool.pays > 0n ? `pays ≈ ${fmtEth(pool.pays)} ETH for ${fmtUsdc(board.amountIn)} USDC` : `cannot fill ${fmtUsdc(board.amountIn)} USDC`;
  const route = isOpenPool(pool) ? (pool.pays > 0n ? "in the route" : "open, but too small for this amount") : "left out of the route";
  return `${poolName(pool.index)}: ${stateLine(pool, board.timestamp)}, fee ${fmtFee(pool.lpFee)}, ${pays}, ${route}.`;
}

/** "Pool A", "A", "pool #27", or a pool id. */
export function findNamed(board: Board, name: string): Pool | undefined {
  const t = name.trim();
  if (/^0x[0-9a-f]{64}$/iu.test(t)) return board.pools.find((p) => sameId(p.id, t as Hex));
  const letter = /^(?:pool\s*)?([a-z])$/iu.exec(t);
  if (letter) return board.pools.find((p) => p.index === letter[1].toUpperCase().charCodeAt(0) - 65);
  const number = /^(?:pool\s*)?#?(\d{1,4})$/iu.exec(t);
  if (number) return board.pools.find((p) => p.index === Number(number[1]) - 1);
  return undefined;
}

function amountOf(text: string | undefined): bigint | null {
  if (text === undefined || text.trim() === "") return DEFAULT_USDC;
  return parseUsdc(text.replace(/\s*usdc$/iu, ""));
}

async function readBoard(ctx: ToolContext, amountIn: bigint): Promise<Board | null> {
  try {
    return await ctx.reads.board(amountIn);
  } catch {
    return null;
  }
}

export async function poolsTool(ctx: ToolContext, input: { amountUsdc?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("pools", ctx, NOT_DEPLOYED);
  const amountIn = amountOf(input.amountUsdc);
  if (amountIn === null || amountIn > MAX_USDC) return no("pools", ctx, "Ask about an amount from 0.000001 to 100 USDC.");
  const board = await readBoard(ctx, amountIn);
  if (!board) return no("pools", ctx, NOT_READ);
  if (board.pools.length === 0) return ok("pools", ctx, [`Read at Base Sepolia block ${board.block}: no pool is open on the watched hook yet.`], none);
  const best = bestQuote(board);
  const shown = board.pools.length < board.total ? ` (${board.pools.length} of ${board.total} shown: the first and the newest)` : "";
  return ok("pools", ctx, [
    `Read at Base Sepolia block ${board.block}${shown}:`,
    ...board.pools.map((p) => poolLine(p, board)),
    best ? `The best open pool for ${fmtUsdc(amountIn)} USDC is ${poolName(best.pool.index)}, ≈ ${fmtEth(best.expectedOut)} ETH.` : `No open pool can fill ${fmtUsdc(amountIn)} USDC right now.`,
  ], factsOf(board.pools));
}

export async function swapTool(ctx: ToolContext, input: { amountUsdc: string; buyToken?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("swap_card", ctx, NOT_DEPLOYED);
  if (input.buyToken && !/^w?eth$/iu.test(input.buyToken.trim())) return no("swap_card", ctx, "This platform swaps USDC for ETH on Base Sepolia only.");
  const amountIn = amountOf(input.amountUsdc);
  if (amountIn === null || amountIn > MAX_USDC) return no("swap_card", ctx, "Swap an amount from 0.000001 to 100 test USDC.");
  const board = await readBoard(ctx, amountIn);
  if (!board) return no("swap_card", ctx, NOT_READ);
  const card: Card = { kind: "swap", amountIn: amountIn.toString() };
  const best = bestQuote(board);
  const out = leftOutPools(board).map((p) => `${poolName(p.index)} (${stateLine(p, board.timestamp)})`);
  const say = [
    best
      ? `Quote at Base Sepolia block ${board.block}: ${fmtUsdc(amountIn)} USDC for ≈ ${fmtEth(best.expectedOut)} ETH through ${poolName(best.pool.index)}, fee ${fmtFee(best.pool.lpFee)}.`
      : `At Base Sepolia block ${board.block} no open pool can fill ${fmtUsdc(amountIn)} USDC, so there is no route right now.`,
    out.length > 0 ? `Left out of the route: ${out.join(", ")}.` : "No pool is left out.",
    "The swap card below quotes again every 2 seconds, builds the transaction through GuardedSwap and checks it; the person signs it in their own wallet.",
  ];
  return ok("swap_card", ctx, say, factsOf(board.pools), card);
}

const WANTS = ["open", "liquidity", "raise", "restore", "test", "where"] as const;
export type Want = (typeof WANTS)[number];
export const isWant = (v: unknown): v is Want => (WANTS as readonly string[]).includes(v as string);

const WANT_STEPS: Record<Want, readonly StepId[]> = {
  open: ["open"],
  liquidity: ["liquidity"],
  raise: ["raise"],
  restore: ["restore", "refuse"],
  test: ["first-test", "retest"],
  where: [],
};

function nowLine(now: Now): string {
  if (now.kind === "finished") return "Your pool went all the way round: opened, raised, refused, set back and open again after the test.";
  if (now.kind !== "step") return "";
  const wait = now.wait ? ` Not yet: ${now.wait}.` : "";
  return `Next step on the card: ${STEP_TITLE[now.step]}. ${STEP_WHAT[now.step]}${wait}`;
}

export async function ownerTool(ctx: ToolContext, input: { want: Want }): Promise<ToolResult> {
  if (!ctx.platform) return no("my_pool", ctx, NOT_DEPLOYED);
  const card: Card = { kind: "owner" };
  if (!ctx.account) return ok("my_pool", ctx, ["No wallet is connected. The card below connects one; a pool belongs to the wallet that opens it."], none, card);
  const [board, params] = await Promise.all([readBoard(ctx, DEFAULT_USDC), ctx.reads.params().catch(() => null)]);
  if (!board || !params) return no("my_pool", ctx, NOT_READ);
  const mine = poolsOf(board, ctx.account);
  const pool = mine.reduce<Pool | null>((a, b) => (a === null || b.index > a.index ? b : a), null);
  const [owner, trace] = pool
    ? await Promise.all([ctx.reads.owner(pool, params.trialUsdc).catch(() => null), ctx.reads.trace(pool.id).catch(() => null)])
    : [null, null];
  if (pool && !owner) return no("my_pool", ctx, NOT_READ);
  const now = ownerNow({
    account: ctx.account,
    // The card checks the network; here only the chain's state counts.
    rightNetwork: true,
    ready: true,
    pool,
    fillsTrial: pool ? (owner?.fillsTrial ?? null) : null,
    feeCap: params.maxFee,
    now: board.timestamp,
    preview: owner?.preview ?? null,
    passedOnce: pool ? passedOnce(trace, pool.openedAtBlock) : null,
    // Whether this visitor saw the refusal is kept in their browser: the card knows, not the chain.
    refusalSeen: false,
  });
  const say: string[] = [];
  if (pool) {
    say.push(`Read at Base Sepolia block ${board.block}: your pool is ${poolName(pool.index)}, ${stateLine(pool, board.timestamp)}, fee ${fmtFee(pool.lpFee)}.`);
    if (mine.length > 1) say.push(`This wallet has opened ${mine.length} pools; this is the newest.`);
  } else {
    say.push(`Read at Base Sepolia block ${board.block}: wallet ${short(ctx.account)} has no pool on the watched hook yet.`);
  }
  const step = now.kind === "step" ? now.step : null;
  const wanted = WANT_STEPS[input.want];
  if (input.want === "test" && pool && owner) {
    say.push(
      owner.preview.outcome === "Passed"
        ? "The test passes now (PoolTester's own preview at this block): anyone may send it, and it opens the pool."
        : `The test would not pass now: ${OUTCOME_TEXT[owner.preview.outcome]}.`,
    );
    if (owner.preview.outcome === "NotStable" && owner.preview.retryAt !== null && owner.preview.retryAt > board.timestamp) say.push(`The quiet time ends in ${age(owner.preview.retryAt - board.timestamp)}.`);
    if (owner.preview.outcome === "AlreadyOpen") say.push("It is already open: nothing to reopen.");
  }
  if (wanted.length > 0 && step && !wanted.includes(step)) {
    say.push(`The path goes one step at a time, in order, so that is not the next step yet.`);
  }
  if (step === "refuse") say.push(`The fee is above what the test accepts (${fmtFee(params.maxFee)}). The card first offers a swap through the pool, to see GuardedSwap refuse it, and can skip that; then it sets the fee back.`);
  if (step === "restore") say.push("Setting the fee back is a change too: the mark stays Narrowed until the test passes again.");
  const line = nowLine(now);
  if (line) say.push(line);
  say.push(pool && pool.mark.status >= NARROWED ? "Only the test opens a narrowed pool; setting the fee back does not." : "The card builds each step's transaction and checks it; you sign in your own wallet.");
  return ok("my_pool", ctx, say, factsOf(pool ? [pool] : [], owner ? { test: owner.preview.outcome === "Passed" ? "passes" : "fails" } : {}), card);
}

/** The change behind a pool's mark, in words, with the seconds only when they were measured. */
function changeWords(c: Change, simulated: boolean): string[] {
  const out = [`The change: fee ${fmtFee(c.change.oldFee)} → ${fmtFee(c.change.newFee)} at Base Sepolia block ${c.change.block} (transaction ${c.change.tx}).`];
  out.push(c.detect ? `Reactive Lasna saw it in transaction ${c.detect.tx}.` : simulated ? "Reactive Lasna's side is not on this fork." : "Reactive Lasna's reaction was not found among the logs read.");
  if (c.mark) {
    const took = tookText(c.took);
    out.push(`PoolGuard wrote the mark at block ${c.mark.block}: ${statusName(c.mark.oldStatus)} → ${statusName(c.mark.newStatus)}${c.mark.kind === "kept" ? " (kept: it was already there)" : ""}, ${took} after the change${simulated && c.took ? ` (${SIM_TOOK})` : ""}.`);
  } else {
    out.push("No mark for this change was found among the logs read.");
  }
  return out;
}

export async function whyPoolTool(ctx: ToolContext, input: { pool?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("why_pool", ctx, NOT_DEPLOYED);
  const board = await readBoard(ctx, DEFAULT_USDC);
  if (!board) return no("why_pool", ctx, NOT_READ);
  let pool = input.pool ? findNamed(board, input.pool) : undefined;
  if (input.pool && !pool) return no("why_pool", ctx, "No pool by that name is on the watched hook. The pools are named Pool A, Pool B and so on.");
  if (!pool) {
    // Newest first, as the owner card shows the wallet's newest pool.
    const newest = (pools: readonly Pool[]) => [...pools].sort((a, b) => b.index - a.index);
    const mine = ctx.account ? newest(board.pools.filter((p) => isAddressEqual(p.owner, ctx.account!) && !isOpenPool(p))) : [];
    const closed = [...mine, ...newest(leftOutPools(board)), ...newest(board.pools.filter((p) => !isOpenPool(p)))];
    pool = closed[0];
  }
  if (!pool) return ok("why_pool", ctx, [`Read at Base Sepolia block ${board.block}: every pool is open; none is marked.`], factsOf(board.pools));
  const name = poolName(pool.index);
  const say = [`Read at Base Sepolia block ${board.block}: ${name} is ${stateLine(pool, board.timestamp)}, fee ${fmtFee(pool.lpFee)}.`];
  if (isOpenPool(pool)) {
    say.push(`${name} is open: GuardedSwap lets swaps through it.`);
    return ok("why_pool", ctx, say, factsOf([pool]));
  }
  if (pool.mark.status < NARROWED) {
    say.push(`${name} changed (change ${pool.change}) and Reactive has reported up to change ${pool.mark.change}: until the mark for the newest change lands, GuardedSwap refuses it.`);
  } else if (pool.mark.markedAt === 0 && pool.mark.change === 0) {
    say.push(`${name} is new: every pool starts Narrowed, and opens once it passes the test.`);
  } else {
    say.push(`PoolGuard marked ${name} ${statusName(pool.mark.status)}${pool.mark.reason ? ` (reason: ${pool.mark.reason})` : ""}. GuardedSwap refuses a pool marked Narrowed or worse inside the transaction.`);
  }
  const trace = await ctx.reads.trace(pool.id).catch(() => null);
  // A change not reported yet is the newest one, not the one behind the mark in force.
  const change = pool.change > pool.mark.change ? (trace?.changes.find((c) => c.change.change === pool.change) ?? null) : changeFor(trace, pool.mark.originTx);
  if (change) say.push(...changeWords(change, ctx.rehearsal !== null));
  else say.push(trace ? "The change behind it is older than the logs read here." : "The pool's logs could not be read just now.");
  say.push("Marks only tighten: setting the fee back does not open the pool; only passing the test does.");
  return ok("why_pool", ctx, say, factsOf([pool]));
}

function verdictWords(v: RevertVerdict, board: Board | null): string {
  const named = (id: Hex) => {
    const p = board?.pools.find((x) => sameId(x.id, id));
    return p ? poolName(p.index) : `pool ${id.slice(0, 10)}`;
  };
  switch (v.kind) {
    case "pool-marked":
      return `Cancelled: ${named(v.poolId)} was marked ${statusName(v.status)} when the transaction ran, and GuardedSwap refused it (PoolNotOpen).`;
    case "pool-changed":
      return `Cancelled: the pool just changed. ${named(v.poolId)} was at change ${v.change} and Reactive had reported change ${v.reported}, so GuardedSwap refused it (PoolChangeNotReported).`;
    case "contract-error":
      return `It reverted with the contract's error ${v.name}; that is not a change of the pool.`;
    case "not-confirmed":
      return `It reverted, but why is not confirmed: ${v.why}.`;
  }
}

export async function whyTxTool(ctx: ToolContext, input: { hash?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("why_tx", ctx, NOT_DEPLOYED);
  const given = input.hash?.trim();
  const hash = given && /^0x[0-9a-f]{64}$/iu.test(given) ? (given as Hex) : given ? null : ctx.recentTx;
  if (!hash) return no("why_tx", ctx, given ? "That is not a transaction hash (0x and 64 hex digits)." : "No transaction from a card in this chat is known. Paste its hash.");
  const read = await ctx.reads.tx(hash, ctx.platform).catch(() => null);
  if (!read) return no("why_tx", ctx, NOT_READ);
  if (!read.found) return ok("why_tx", ctx, [`Transaction ${hash} is not on Base Sepolia${ctx.rehearsal ? " (this local fork)" : ""}.`], none);
  const p = ctx.platform;
  // The cards send to these, and the owner card's liquidity steps to Uniswap's PositionManager.
  const ours = read.to !== null && [p.guardedSwap, p.hook, p.tester, p.guard, UNISWAP.positionManager].some((a) => isAddressEqual(a, read.to!));
  const say = [`Transaction ${hash}${read.block !== null ? ` at Base Sepolia block ${read.block}` : ""}:`];
  if (!ours) {
    say.push("It was not sent to this platform's contracts, so there is nothing here to explain about it.");
    return ok("why_tx", ctx, say, { pools: {}, tx: "other" });
  }
  if (read.status === "pending") return ok("why_tx", ctx, [...say, "It is not in a block yet."], { pools: {}, tx: "pending" });
  if (read.status === "success") {
    say.push(read.to && isAddressEqual(read.to, p.guardedSwap) ? "It went through: the pool was open inside the transaction." : "It went through.");
    return ok("why_tx", ctx, say, { pools: {}, tx: "success" });
  }
  const board = await readBoard(ctx, DEFAULT_USDC);
  say.push(read.verdict ? verdictWords(read.verdict, board) : "It reverted.");
  const poolVerdict = read.verdict && (read.verdict.kind === "pool-marked" || read.verdict.kind === "pool-changed") ? read.verdict : null;
  if (poolVerdict) {
    say.push(`Nothing was swapped: the USDC stayed in the wallet${read.gasSpent !== null ? `, and only the network fee was spent (${feeText(read.gasSpent)})` : ""}.`);
    const trace = await ctx.reads.trace(poolVerdict.poolId).catch(() => null);
    const change = trace?.changes.find((c) => read.block !== null && c.change.block <= read.block) ?? null;
    if (change) say.push(...changeWords(change, ctx.rehearsal !== null));
  } else if (read.gasSpent !== null) {
    say.push(`The network fee spent: ${feeText(read.gasSpent)}.`);
  }
  // The pool's state now, so that the answer cannot give the state it was cancelled on as today's.
  return ok("why_tx", ctx, say, factsOf(board?.pools.filter((p) => poolVerdict && sameId(p.id, poolVerdict.poolId)) ?? [], { tx: poolVerdict ? "cancelled" : "reverted" }));
}
