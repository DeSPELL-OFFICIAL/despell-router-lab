import { isAddressEqual, type Address, type Hex } from "viem";
import { bestQuote, isOpenPool, leftOutPools, poolName, poolsOf, sameId, stateLine, type Board, type Pool } from "@/lib/reactive/board";
import { feeText } from "@/lib/reactive/card";
import { ownerNow, STEP_TITLE, STEP_WHAT, OUTCOME_TEXT, type StepId } from "@/lib/reactive/owner";
import { UNISWAP, type Platform } from "@/lib/reactive/platform";
import { changeFor, passedOnce, type PoolTrace } from "@/lib/reactive/pool-trace";
import type { OwnerRead, Params } from "@/lib/reactive/reads";
import type { RevertVerdict } from "@/lib/reactive/revert";
import { NARROWED, SMALL_CAP, age, statusName } from "@/lib/reactive/status";
import { tookText, UNREPORTED, type Change, type Took } from "@/lib/reactive/trace";
import { parseUsdc } from "@/lib/reactive/swap-view";
import { fmtEth, fmtFee, fmtUsdc, short } from "@/lib/swap/format";
import { koWait, OUTCOME_KO, STEP_TITLE_KO, STEP_WHAT_KO } from "./owner-words";
import { ASK_KEY, koAge, koPool, listEn, listKo, subject, topic, words, type Reply, type Words } from "./reply";

/*
  What the chat's tools do. Each one reads the chain (through `ChainReads`, so
  the tests hand in their own) and answers in sentences written here from the
  values read: line by line for the reads shown under the answer (`say`), and
  as the answer itself, in Korean and English, with what was found, why and
  what to do next (`reply`, reply.ts). The model never words a tool's answer.
  Two tools also name a card for the page to show: the swap card or the
  owner's path. A card names no transaction; the page builds and checks the
  bytes itself (swap-plan, owner-plan), and only the person signs.
*/

export const TOOL_NAMES = ["pools", "swap_card", "my_pool", "why_pool", "why_tx"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** What the page shows for a tool's answer. `amountIn`: USDC units, as a decimal string. */
export type Card = { kind: "swap"; amountIn: string } | { kind: "owner" };

export type ToolResult = {
  tool: ToolName;
  ok: boolean;
  /** No Reactive network behind the marks: a local fork. */
  simulated: boolean;
  /** What was read, line by line, in English: shown under the answer. */
  say: string[];
  /** The answer: what was found, why, and what to do next, in Korean and English (reply.ts). */
  reply: Reply;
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

/** A quote with no amount named: an amount the testnet pools can fill, so the first answer is not "cannot fill". */
export const DEFAULT_USDC = 1_000_000n;
export const MAX_USDC = 100_000_000n;

const NOT_DEPLOYED = words(
  "The platform's contracts are not deployed on Base Sepolia yet, so there is nothing to read.",
  "플랫폼 계약이 아직 Base Sepolia에 배포되지 않아서 읽을 것이 없어요.",
);
export const NOT_READ = words("The chain did not answer just now. Ask again in a moment.", "체인이 방금 답하지 않았어요. 잠시 뒤 다시 물어봐 주세요.");
const SIM_TOOK = "simulated: on this local fork a script writes the mark, there is no Reactive network";
const SIM_TOOK_KO = "이건 흉내예요. 이 로컬 포크에는 Reactive 망이 없고 스크립트가 표시를 써요.";

/** `feeText` in Korean. */
const koFee = (wei: bigint) => (wei > 0n && fmtEth(wei) === "0" ? "0.00000001 ETH 미만" : `${fmtEth(wei)} ETH`);

const ok = (tool: ToolName, ctx: ToolContext, say: string[], reply: Reply, card?: Card): ToolResult => ({ tool, ok: true, simulated: ctx.rehearsal !== null, say, reply, ...(card ? { card } : {}) });
export const no = (tool: ToolName, ctx: ToolContext, w: Words): ToolResult => ({ tool, ok: false, simulated: ctx.rehearsal !== null, say: [w.en], reply: { what: [w], why: [], next: null } });

/** The contracts a card sends to: the platform's, and Uniswap's PositionManager for the owner card's liquidity steps. */
export function isOurs(p: Platform, to: Address | null): boolean {
  return to !== null && [p.guardedSwap, p.hook, p.tester, p.guard, UNISWAP.positionManager].some((a) => isAddressEqual(a, to));
}

/** "Open", "Narrowed · 12 s ago", with the fee and what it pays. */
function poolLine(pool: Pool, board: Board): string {
  const pays = pool.pays > 0n ? `pays ≈ ${fmtEth(pool.pays)} ETH for ${fmtUsdc(board.amountIn)} USDC` : `cannot fill ${fmtUsdc(board.amountIn)} USDC`;
  const route = isOpenPool(pool) ? (pool.pays > 0n ? "in the route" : "open, but too small for this amount") : "left out of the route";
  return `${poolName(pool.index)}: ${stateLine(pool, board.timestamp)}, fee ${fmtFee(pool.lpFee)}, ${pays}, ${route}.`;
}

const MARK_REASON: Record<string, { en: string; ko: string }> = {
  fee_changed: { en: " after its fee changed", ko: "수수료가 바뀌어 " },
  [UNREPORTED]: { en: " because a change went unreported", ko: "알려지지 않은 변화가 있어서 " },
  "": { en: "", ko: "" },
};

/** Why a pool that is not open is refused, without its name: "is Narrowed, marked by PoolGuard 3 s ago ...". */
function closedCore(pool: Pool, t: number): { en: string; ko: string } {
  if (pool.mark.status < NARROWED) {
    const since = pool.changedAt > 0 ? pool.changedAt : null;
    return {
      en: `changed${since ? ` ${age(t - since)} ago` : ""} and Reactive has not reported it yet, so GuardedSwap refuses it until it does`,
      ko: `${since ? `${koAge(t - since)} 전에 ` : ""}바뀌었는데 Reactive가 아직 알리지 않아서, 알릴 때까지 GuardedSwap이 거절해요`,
    };
  }
  if (pool.mark.markedAt === 0) {
    return { en: "is new and not tested yet, and every pool stays Narrowed until it passes the test", ko: "새로 열린 풀이라 아직 시험 전이에요. 모든 풀은 시험을 통과할 때까지 Narrowed예요" };
  }
  const status = statusName(pool.mark.status);
  const reason = MARK_REASON[pool.mark.reason] ?? { en: ` (reason: ${pool.mark.reason})`, ko: `(까닭: ${pool.mark.reason}) ` };
  const ago = t - pool.mark.markedAt;
  return {
    en: `is ${status}, marked by PoolGuard ${age(ago)} ago${reason.en}, and GuardedSwap refuses it`,
    ko: `${reason.ko}${koAge(ago)} 전에 PoolGuard가 ${status}로 표시해서 GuardedSwap이 거절해요`,
  };
}

/** A pool's state in one sentence, keyed so that two tools say it once. */
function stateWords(pool: Pool, t: number): Words {
  const name = poolName(pool.index);
  const ko = koPool(name);
  if (isOpenPool(pool)) {
    const cap = pool.mark.status === SMALL_CAP ? " (Small cap)" : "";
    return words(`${name} is open${cap}: GuardedSwap lets swaps through it.`, `${topic(ko)} 열려 있어서${cap} GuardedSwap이 스왑을 통과시켜요.`, `state:${name}`);
  }
  const core = closedCore(pool, t);
  return words(`${name} ${core.en}.`, `${topic(ko)} ${core.ko}.`, `state:${name}`);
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

export function amountOf(text: string | undefined): bigint | null {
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

const are = (n: number) => (n === 1 ? "is" : "are");

/** The best quote for an amount, keyed by the amount: the pools tool and the swap card say it once. */
function quoteWords(board: Board, amountIn: bigint, withBlock = true): Words {
  const best = bestQuote(board);
  const at = `Read at Base Sepolia block ${board.block}`;
  const atKo = `Base Sepolia 블록 ${board.block} 기준으로`;
  const amt = fmtUsdc(amountIn);
  if (!best) {
    return withBlock
      ? words(`${at}: no open pool can fill ${amt} USDC, so there is no route right now.`, `${atKo} ${amt} USDC를 채울 열린 풀이 없어서 지금은 경로가 없어요.`, `quote:${amountIn}`)
      : words(`No open pool can fill ${amt} USDC right now.`, `지금은 ${amt} USDC를 채울 열린 풀이 없어요.`, `quote:${amountIn}`);
  }
  const name = poolName(best.pool.index);
  if (!withBlock) {
    return words(
      `For ${amt} USDC the best is ${name}: about ${fmtEth(best.expectedOut)} ETH, fee ${fmtFee(best.pool.lpFee)}.`,
      `${amt} USDC라면 ${subject(koPool(name))} 약 ${fmtEth(best.expectedOut)} ETH로 가장 많이 줘요(수수료 ${fmtFee(best.pool.lpFee)}).`,
      `quote:${amountIn}`,
    );
  }
  return words(
    `${at}: ${amt} USDC gets about ${fmtEth(best.expectedOut)} ETH through ${name}, fee ${fmtFee(best.pool.lpFee)}.`,
    `${atKo} ${amt} USDC는 ${koPool(name)}에서 약 ${fmtEth(best.expectedOut)} ETH가 돼요(수수료 ${fmtFee(best.pool.lpFee)}).`,
    `quote:${amountIn}`,
  );
}

const ASK_AMOUNT = words(
  "To swap, say an amount: the card quotes through the best open pool, and you sign in your own wallet.",
  "바꾸시려면 금액을 말씀해 주세요. 카드가 가장 좋은 열린 풀로 견적을 내고, 서명은 본인 지갑에서 해요.",
);
/** No card is shown unless the person's own words plainly ask for that amount (intent.ts). */
export const ASK_SWAP = words(
  'How many USDC should be swapped to ETH? Say it in one line, for example "Swap 1 USDC to ETH".',
  "몇 USDC를 ETH로 바꿀까요? 「1 USDC를 ETH로 바꿔줘」처럼 한 줄로 말씀해 주세요.",
  ASK_KEY,
);
const ASK_TEST = words(
  'To open it again, ask "can it open again?": the owner card shows the test, which anyone may send.',
  "다시 열려면 「다시 열 수 있어?」라고 물어보세요. 풀 주인 카드에서 시험을 보여 드려요. 시험은 누구나 보낼 수 있어요.",
);
const ONLY_TEST = words(
  "Marks only tighten: setting the fee back does not open the pool; only passing the test does.",
  "표시는 조여지기만 해서, 수수료를 되돌려도 열리지 않고 시험을 통과해야만 열려요.",
  "only-test",
);

export async function poolsTool(ctx: ToolContext, input: { amountUsdc?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("pools", ctx, NOT_DEPLOYED);
  const amountIn = amountOf(input.amountUsdc);
  if (amountIn === null || amountIn > MAX_USDC) return no("pools", ctx, words("Ask about an amount from 0.000001 to 100 USDC.", "0.000001에서 100 USDC 사이의 금액으로 물어봐 주세요."));
  const board = await readBoard(ctx, amountIn);
  if (!board) return no("pools", ctx, NOT_READ);
  if (board.pools.length === 0) {
    const empty = words(`Read at Base Sepolia block ${board.block}: no pool is open on the watched hook yet.`, `Base Sepolia 블록 ${board.block} 기준으로 감시하는 훅에 열린 풀이 아직 없어요.`);
    return ok("pools", ctx, [empty.en], { what: [empty], why: [], next: words('You can open one: ask "open my pool".', "「내 풀 열어줘」라고 하시면 풀을 열 수 있어요.") });
  }
  const shown = board.pools.length < board.total ? ` (${board.pools.length} of ${board.total} shown: the first and the newest)` : "";
  const shownKo = board.pools.length < board.total ? `(전체 ${board.total}개 중 처음과 가장 최근 ${board.pools.length}개)` : "";
  const open = board.pools.filter(isOpenPool).map((p) => poolName(p.index));
  const shut = board.pools.filter((p) => !isOpenPool(p));
  const n = board.pools.length;
  const en = open.length === 0 ? "none is open" : open.length === n ? (n === 1 ? `${open[0]} is open` : "all are open") : `${listEn(open)} ${are(open.length)} open`;
  const ko = open.length === 0 ? "열린 풀이 없어요" : open.length === n ? (n === 1 ? `${subject(koPool(open[0]))} 열려 있어요` : "모두 열려 있어요") : `${subject(listKo(open))} 열려 있어요`;
  const what = [
    words(`Read at Base Sepolia block ${board.block}${shown}: of ${n} pool${n === 1 ? "" : "s"}, ${en}.`, `Base Sepolia 블록 ${board.block} 기준으로${shownKo} 풀 ${n}개 가운데 ${ko}.`),
    quoteWords(board, amountIn, false),
  ];
  const why = shut.map((p) => stateWords(p, board.timestamp));
  const best = bestQuote(board);
  const say = [
    `Read at Base Sepolia block ${board.block}${shown}:`,
    ...board.pools.map((p) => poolLine(p, board)),
    best ? `The best open pool for ${fmtUsdc(amountIn)} USDC is ${poolName(best.pool.index)}, ≈ ${fmtEth(best.expectedOut)} ETH.` : `No open pool can fill ${fmtUsdc(amountIn)} USDC right now.`,
  ];
  return ok("pools", ctx, say, { what, why, next: ASK_AMOUNT });
}

/** The buy token a swap card can have: ETH, also when none is named. */
export const buysEth = (token: string | undefined) => !token || /^w?eth$/iu.test(token.trim());

export async function swapTool(ctx: ToolContext, input: { amountUsdc: string; buyToken?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("swap_card", ctx, NOT_DEPLOYED);
  if (!buysEth(input.buyToken)) return no("swap_card", ctx, words("This platform swaps USDC for ETH on Base Sepolia only.", "이 플랫폼은 Base Sepolia에서 USDC를 ETH로만 바꿔요."));
  const amountIn = amountOf(input.amountUsdc);
  if (amountIn === null || amountIn > MAX_USDC) return no("swap_card", ctx, words("Swap an amount from 0.000001 to 100 test USDC.", "0.000001에서 100 테스트 USDC 사이의 금액만 바꿀 수 있어요."));
  const board = await readBoard(ctx, amountIn);
  if (!board) return no("swap_card", ctx, NOT_READ);
  const card: Card = { kind: "swap", amountIn: amountIn.toString() };
  const best = bestQuote(board);
  const left = leftOutPools(board);
  const out = left.map((p) => `${poolName(p.index)} (${stateLine(p, board.timestamp)})`);
  const say = [
    best
      ? `Quote at Base Sepolia block ${board.block}: ${fmtUsdc(amountIn)} USDC for ≈ ${fmtEth(best.expectedOut)} ETH through ${poolName(best.pool.index)}, fee ${fmtFee(best.pool.lpFee)}.`
      : `At Base Sepolia block ${board.block} no open pool can fill ${fmtUsdc(amountIn)} USDC, so there is no route right now.`,
    out.length > 0 ? `Left out of the route: ${out.join(", ")}.` : "No pool is left out.",
    "The swap card below keeps quoting, builds the transaction through GuardedSwap and checks it; the person signs it in their own wallet.",
  ];
  const why = left.map((p): Words => {
    const name = poolName(p.index);
    const core = closedCore(p, board.timestamp);
    return words(`${name} is left out of the route: it ${core.en}.`, `${topic(koPool(name))} 경로에서 뺐어요. ${core.ko}.`, `state:${name}`);
  });
  const next = best
    ? words(
        "Check the amount and what you get on the card below, then sign in your own wallet; the card reads the quote again until you sign.",
        "아래 카드에서 금액과 받을 양을 확인하고 본인 지갑으로 서명하세요. 카드는 서명 전까지 견적을 다시 읽어요.",
      )
    : words("The card below shows a route once an open pool can fill it; a smaller amount may fit now.", "열린 풀이 채울 수 있게 되면 아래 카드에 경로가 떠요. 더 적은 금액은 지금도 될 수 있어요.");
  return ok("swap_card", ctx, say, { what: [quoteWords(board, amountIn)], why, next }, card);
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

const FINISHED = words(
  "Your pool went all the way round: opened, raised, refused, set back and open again after the test.",
  "이 풀은 한 바퀴를 다 돌았어요. 열고, 수수료를 올리고, 거절되고, 되돌리고, 시험 뒤에 다시 열렸어요.",
);

export async function ownerTool(ctx: ToolContext, input: { want: Want }): Promise<ToolResult> {
  if (!ctx.platform) return no("my_pool", ctx, NOT_DEPLOYED);
  const card: Card = { kind: "owner" };
  if (!ctx.account) {
    const none = words("No wallet is connected.", "연결된 지갑이 없어요.");
    const next = words("Connect one on the card below; a pool belongs to the wallet that opens it.", "아래 카드에서 지갑을 연결하세요. 풀은 그 풀을 연 지갑의 것이에요.");
    return ok("my_pool", ctx, [`${none.en} The card below connects one; a pool belongs to the wallet that opens it.`], { what: [none], why: [], next }, card);
  }
  const [board, params] = await Promise.all([readBoard(ctx, DEFAULT_USDC), ctx.reads.params().catch(() => null)]);
  if (!board || !params) return no("my_pool", ctx, NOT_READ);
  const mine = poolsOf(board, ctx.account);
  const pool = mine.reduce<Pool | null>((a, b) => (a === null || b.index > a.index ? b : a), null);
  const [owner, trace] = pool
    ? await Promise.all([ctx.reads.owner(pool, params.trialUsdc).catch(() => null), ctx.reads.trace(pool.id).catch(() => null)])
    : [null, null];
  if (pool && !owner) return no("my_pool", ctx, NOT_READ);
  const facts = {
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
  };
  const now = ownerNow(facts);
  const say: string[] = [];
  const what: Words[] = [];
  const why: Words[] = [];
  const at = `Read at Base Sepolia block ${board.block}`;
  const atKo = `Base Sepolia 블록 ${board.block} 기준으로`;
  if (pool) {
    const name = poolName(pool.index);
    say.push(`${at}: your pool is ${name}, ${stateLine(pool, board.timestamp)}, fee ${fmtFee(pool.lpFee)}.`);
    what.push(
      mine.length > 1
        ? words(`${at}: your newest pool of ${mine.length} is ${name}, fee ${fmtFee(pool.lpFee)}.`, `${atKo} 이 지갑이 연 풀 ${mine.length}개 가운데 가장 최근 풀은 ${koPool(name)}이고, 수수료는 ${fmtFee(pool.lpFee)}예요.`)
        : words(`${at}: your pool is ${name}, fee ${fmtFee(pool.lpFee)}.`, `${atKo} 이 지갑의 풀은 ${koPool(name)}이고, 수수료는 ${fmtFee(pool.lpFee)}예요.`),
      stateWords(pool, board.timestamp),
    );
    if (mine.length > 1) say.push(`This wallet has opened ${mine.length} pools; this is the newest.`);
  } else {
    const none = words(`${at}: wallet ${short(ctx.account)} has no pool on the watched hook yet.`, `${atKo} 지갑 ${short(ctx.account)}에는 감시하는 훅의 풀이 아직 없어요.`);
    say.push(none.en);
    what.push(none);
  }
  const step = now.kind === "step" ? now.step : null;
  const wanted = WANT_STEPS[input.want];
  if (input.want === "test" && pool && owner) {
    const o = owner.preview.outcome;
    const test =
      o === "Passed"
        ? words(
            "The test passes now (PoolTester's own preview at this block): anyone may send it, and it opens the pool.",
            "지금 시험이 통과해요(이 블록에서 PoolTester가 미리 돌려 본 결과). 누구나 보낼 수 있고, 통과하면 풀이 열려요.",
          )
        : words(`The test would not pass now: ${OUTCOME_TEXT[o]}.`, `지금은 시험이 통과하지 않아요. ${OUTCOME_KO[o]}.`);
    say.push(test.en);
    what.push(test);
    if (o === "NotStable" && owner.preview.retryAt !== null && owner.preview.retryAt > board.timestamp) {
      const left = owner.preview.retryAt - board.timestamp;
      const quiet = words(`The quiet time ends in ${age(left)}.`, `조용한 시간은 ${koAge(left)} 뒤에 끝나요.`);
      say.push(quiet.en);
      why.push(quiet);
    }
    if (o === "AlreadyOpen") {
      const already = words("It is already open: nothing to reopen.", "이미 열려 있어서 다시 열 것이 없어요.");
      say.push(already.en);
      why.push(already);
    }
  }
  if (wanted.length > 0 && step && !wanted.includes(step)) {
    const order = words("The path goes one step at a time, in order, so there is a step to do before that one.", "걸음은 순서대로 하나씩 가서, 그 전에 할 걸음이 있어요.");
    say.push(order.en);
    why.push(order);
  }
  if (step === "refuse") {
    const fee = words(
      `The fee is above what the test accepts (${fmtFee(params.maxFee)}). The card first offers a swap through the pool, to see GuardedSwap refuse it, and can skip that; then it sets the fee back.`,
      `수수료가 시험이 받는 상한(${fmtFee(params.maxFee)})보다 높아요. 카드는 먼저 이 풀로 스왑을 시도해 GuardedSwap이 거절하는 것을 보여 주고(건너뛸 수 있어요), 그다음 수수료를 되돌려요.`,
    );
    say.push(fee.en);
    why.push(fee);
  }
  if (step === "restore") {
    const back = words("Setting the fee back is a change too: the mark stays Narrowed until the test passes again.", "수수료를 되돌리는 것도 변화라서, 시험을 다시 통과할 때까지 Narrowed 표시가 남아요.");
    say.push(back.en);
    why.push(back);
  }
  if (pool && pool.mark.status >= NARROWED && (input.want === "restore" || input.want === "test")) why.push(ONLY_TEST);
  let next: Words | null = null;
  if (now.kind === "finished") {
    say.push(FINISHED.en);
    what.push(FINISHED);
  } else if (now.kind === "step") {
    const wait = now.wait ? ` Not yet (${now.wait}).` : "";
    const waitKo = koWait(now, facts, pool);
    next = words(
      `Next step on the card: ${STEP_TITLE[now.step]}. ${STEP_WHAT[now.step]}${wait}`,
      `카드의 다음 걸음은 「${STEP_TITLE_KO[now.step]}」예요. ${STEP_WHAT_KO[now.step]}${waitKo ? ` 아직은 기다려야 해요. ${waitKo}.` : ""}`,
    );
    say.push(next.en);
  }
  say.push(pool && pool.mark.status >= NARROWED ? "Only the test opens a narrowed pool; setting the fee back does not." : "The card builds each step's transaction and checks it; you sign in your own wallet.");
  return ok("my_pool", ctx, say, { what, why, next }, card);
}

/** "2 s · 2 blocks" in Korean, as a sentence's end, with how precise the seconds are. */
function koTook(t: Took): string {
  return t.precision === "ms" ? `${t.seconds.toFixed(1)}초 · ${t.blocks}블록이 걸렸어요` : `${t.seconds}초 · ${t.blocks}블록이 걸렸어요(블록 시각이 초 단위라 1초 안쪽은 알 수 없어요)`;
}

/** The change behind a pool's mark: lines for the reads, and the sentence of the answer, with the time only as measured. */
function changeWords(c: Change, simulated: boolean): { lines: string[]; why: Words } {
  const out = [`The change: fee ${fmtFee(c.change.oldFee)} → ${fmtFee(c.change.newFee)} at Base Sepolia block ${c.change.block} (transaction ${c.change.tx}).`];
  out.push(c.detect ? `Reactive Lasna saw it in transaction ${c.detect.tx}.` : simulated ? "Reactive Lasna's side is not on this fork." : "Reactive Lasna's reaction was not found among the logs read.");
  const fee = `${fmtFee(c.change.oldFee)} to ${fmtFee(c.change.newFee)}`;
  const feeKo = `${fmtFee(c.change.oldFee)}에서 ${fmtFee(c.change.newFee)}로`;
  const sim = simulated && c.took ? ` (${SIM_TOOK})` : "";
  const simKo = simulated && c.took ? ` ${SIM_TOOK_KO}` : "";
  if (!c.mark) {
    out.push("No mark for this change was found among the logs read.");
    return {
      lines: out,
      why: words(`Its fee went from ${fee} at Base Sepolia block ${c.change.block}; no mark for that change was found among the logs read.`, `블록 ${c.change.block}에서 수수료가 ${feeKo} 바뀌었는데, 그 변화의 표시는 읽은 로그에서 찾지 못했어요.`),
    };
  }
  const kept = c.mark.kind === "kept" ? " (kept: it was already there)" : "";
  out.push(`PoolGuard wrote the mark at block ${c.mark.block}: ${statusName(c.mark.oldStatus)} → ${statusName(c.mark.newStatus)}${kept}, ${tookText(c.took)} after the change${sim}.`);
  const en = c.took
    ? `Its fee went from ${fee} at Base Sepolia block ${c.change.block}, and PoolGuard wrote the mark at block ${c.mark.block}${kept}, ${tookText(c.took)} after the change${sim}.`
    : `Its fee went from ${fee} at Base Sepolia block ${c.change.block}, and PoolGuard wrote the mark at block ${c.mark.block}${kept}; the time between was not measured.`;
  const ko = c.took
    ? `블록 ${c.change.block}에서 수수료가 ${feeKo} 바뀌었고, PoolGuard가 블록 ${c.mark.block}에 표시를 썼어요. 변화 뒤 ${koTook(c.took)}.${simKo}`
    : `블록 ${c.change.block}에서 수수료가 ${feeKo} 바뀌었고, PoolGuard가 블록 ${c.mark.block}에 표시를 썼어요. 그 사이 시간은 재지 못했어요.`;
  return { lines: out, why: words(en, ko) };
}

const NO_TRACE = words("The pool's logs could not be read just now.", "풀의 로그를 방금 읽지 못했어요.");
const OLD_TRACE = words("The change behind it is older than the logs read here.", "그 표시를 낳은 변화는 여기서 읽은 로그보다 오래됐어요.");

export async function whyPoolTool(ctx: ToolContext, input: { pool?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("why_pool", ctx, NOT_DEPLOYED);
  const board = await readBoard(ctx, DEFAULT_USDC);
  if (!board) return no("why_pool", ctx, NOT_READ);
  let pool = input.pool ? findNamed(board, input.pool) : undefined;
  if (input.pool && !pool) {
    return no("why_pool", ctx, words("No pool by that name is on the watched hook. The pools are named Pool A, Pool B and so on.", "그 이름의 풀은 감시하는 훅에 없어요. 풀 이름은 풀 A, 풀 B처럼 붙어요."));
  }
  if (!pool) {
    // Newest first, as the owner card shows the wallet's newest pool.
    const newest = (pools: readonly Pool[]) => [...pools].sort((a, b) => b.index - a.index);
    const mine = ctx.account ? newest(board.pools.filter((p) => isAddressEqual(p.owner, ctx.account!) && !isOpenPool(p))) : [];
    const closed = [...mine, ...newest(leftOutPools(board)), ...newest(board.pools.filter((p) => !isOpenPool(p)))];
    pool = closed[0];
  }
  const swapNow = words("You can swap through it now: say an amount.", "지금 이 풀로 스왑할 수 있어요. 금액을 말씀해 주세요.");
  if (!pool) {
    const all = words(`Read at Base Sepolia block ${board.block}: every pool is open; none is marked.`, `Base Sepolia 블록 ${board.block} 기준으로 모든 풀이 열려 있고, 표시된 풀은 없어요.`);
    return ok("why_pool", ctx, [all.en], { what: [all], why: [], next: ASK_AMOUNT });
  }
  const name = poolName(pool.index);
  const say = [`Read at Base Sepolia block ${board.block}: ${name} is ${stateLine(pool, board.timestamp)}, fee ${fmtFee(pool.lpFee)}.`];
  const read = stateWords(pool, board.timestamp);
  const state = words(`Read at Base Sepolia block ${board.block}: ${read.en}`, `Base Sepolia 블록 ${board.block} 기준으로 ${read.ko}`, read.key);
  if (isOpenPool(pool)) {
    say.push(`${name} is open: GuardedSwap lets swaps through it.`);
    return ok("why_pool", ctx, say, { what: [state], why: [], next: swapNow });
  }
  if (pool.mark.status < NARROWED) {
    say.push(`${name} changed (change ${pool.change}) and Reactive has reported up to change ${pool.mark.change}: until the mark for the newest change lands, GuardedSwap refuses it.`);
  } else if (pool.mark.markedAt === 0 && pool.mark.change === 0) {
    say.push(`${name} is new: every pool starts Narrowed, and opens once it passes the test.`);
  } else {
    say.push(`PoolGuard marked ${name} ${statusName(pool.mark.status)}${pool.mark.reason ? ` (reason: ${pool.mark.reason})` : ""}. GuardedSwap refuses a pool marked Narrowed or worse inside the transaction.`);
  }
  const why: Words[] = [];
  const trace = await ctx.reads.trace(pool.id).catch(() => null);
  // A change not reported yet is the newest one, not the one behind the mark in force.
  const change = pool.change > pool.mark.change ? (trace?.changes.find((c) => c.change.change === pool.change) ?? null) : changeFor(trace, pool.mark.originTx);
  const isNew = pool.mark.markedAt === 0 && pool.mark.change === 0;
  if (change) {
    const w = changeWords(change, ctx.rehearsal !== null);
    say.push(...w.lines);
    why.push(w.why);
  } else if (!isNew) {
    const missing = trace ? OLD_TRACE : NO_TRACE;
    say.push(missing.en);
    why.push(missing);
  }
  say.push(ONLY_TEST.en);
  if (pool.mark.status >= NARROWED && !isNew) why.push(ONLY_TEST);
  const next =
    pool.mark.status < NARROWED
      ? words('Once the mark lands, the test can open it again: ask "can it open again?".', "표시가 오고 나면 시험으로 다시 열 수 있어요. 「다시 열 수 있어?」라고 물어보세요.")
      : isNew
        ? words('To open it, ask "can it open again?": the owner card shows the test, which anyone may send.', "열려면 「다시 열 수 있어?」라고 물어보세요. 풀 주인 카드에서 시험을 보여 드려요. 시험은 누구나 보낼 수 있어요.")
        : ASK_TEST;
  return ok("why_pool", ctx, say, { what: [state], why, next });
}

/** The pool a verdict names, as the board has it. */
const namedPool = (board: Board | null, id: Hex) => {
  const p = board?.pools.find((x) => sameId(x.id, id));
  return p ? poolName(p.index) : `pool ${id.slice(0, 10)}`;
};

function verdictWords(v: RevertVerdict, board: Board | null): string {
  switch (v.kind) {
    case "pool-marked":
      return `Cancelled: ${namedPool(board, v.poolId)} was marked ${statusName(v.status)} when the transaction ran, and GuardedSwap refused it (PoolNotOpen).`;
    case "pool-changed":
      return `Cancelled: the pool just changed. ${namedPool(board, v.poolId)} was at change ${v.change} and Reactive had reported change ${v.reported}, so GuardedSwap refused it (PoolChangeNotReported).`;
    case "contract-error":
      return `It reverted with the contract's error ${v.name}; that is not a change of the pool.`;
    case "not-confirmed":
      return `It reverted, but why is not confirmed: ${v.why}.`;
  }
}

/** revert.ts's reasons for not confirming, in Korean. */
const NOT_CONFIRMED_KO: Record<string, string> = {
  "the state it ran on could not be read": "그 거래가 돈 상태를 읽지 못했어요",
  "the contract gave no error this page knows": "계약이 이 페이지가 모르는 오류를 냈어요",
  "the same call does not fail on the blocks around it": "같은 호출이 앞뒤 블록에서는 실패하지 않아요",
  "the pool changed in the same block, but not shown to be before this transaction": "같은 블록에서 풀이 바뀌었지만, 이 거래보다 먼저였는지는 보이지 않아요",
  "the transaction's block could not be read": "거래가 든 블록을 읽지 못했어요",
};

export async function whyTxTool(ctx: ToolContext, input: { hash?: string }): Promise<ToolResult> {
  if (!ctx.platform) return no("why_tx", ctx, NOT_DEPLOYED);
  const given = input.hash?.trim();
  const hash = given && /^0x[0-9a-f]{64}$/iu.test(given) ? (given as Hex) : given ? null : ctx.recentTx;
  if (!hash) {
    return no(
      "why_tx",
      ctx,
      given
        ? words("That is not a transaction hash (0x and 64 hex digits).", "그건 거래 해시가 아니에요(0x와 16진수 64자리).")
        : words("No transaction from a card in this chat is known. Paste its hash.", "이 채팅의 카드가 보낸 거래가 아직 없어요. 거래 해시를 붙여 넣어 주세요."),
    );
  }
  const read = await ctx.reads.tx(hash, ctx.platform).catch(() => null);
  if (!read) return no("why_tx", ctx, NOT_READ);
  // Not read: a hash the chain does not know is no fact to repeat.
  if (!read.found) {
    return no("why_tx", ctx, words(`That transaction is not on Base Sepolia${ctx.rehearsal ? " (this local fork)" : ""}.`, `그 거래는 Base Sepolia${ctx.rehearsal ? "(이 로컬 포크)" : ""}에 없어요.`));
  }
  const p = ctx.platform;
  const say = [`Transaction ${hash}${read.block !== null ? ` at Base Sepolia block ${read.block}` : ""}:`];
  const at = read.block !== null ? ` at Base Sepolia block ${read.block}` : "";
  const atKo = read.block !== null ? `Base Sepolia 블록 ${read.block}에서 ` : "";
  if (!isOurs(p, read.to)) {
    const other = words("That transaction was not sent to this platform's contracts, so there is nothing here to explain about it.", "그 거래는 이 플랫폼의 계약으로 간 것이 아니라서, 여기서 설명할 것이 없어요.");
    say.push("It was not sent to this platform's contracts, so there is nothing here to explain about it.");
    return ok("why_tx", ctx, say, { what: [other], why: [], next: null });
  }
  if (read.status === "pending") {
    say.push("It is not in a block yet.");
    return ok("why_tx", ctx, say, {
      what: [words("That transaction is not in a block yet.", "그 거래는 아직 블록에 들어가지 않았어요.")],
      why: [],
      next: words("Ask again once it is in a block.", "블록에 들어간 뒤 다시 물어봐 주세요."),
    });
  }
  if (read.status === "success") {
    const swap = read.to !== null && isAddressEqual(read.to, p.guardedSwap);
    say.push(swap ? "It went through: the pool was open inside the transaction." : "It went through.");
    const went = swap
      ? words(`That swap went through${at}: the pool was open inside the transaction.`, `그 스왑은 ${atKo}통과했어요. 거래 안에서 풀이 열려 있었어요.`)
      : words(`That transaction went through${at}.`, `그 거래는 ${atKo}통과했어요.`);
    return ok("why_tx", ctx, say, { what: [went], why: [], next: null });
  }
  const board = await readBoard(ctx, DEFAULT_USDC);
  say.push(read.verdict ? verdictWords(read.verdict, board) : "It reverted.");
  const v = read.verdict;
  const fee = read.gasSpent !== null ? feeText(read.gasSpent) : null;
  const feeKo = read.gasSpent !== null ? koFee(read.gasSpent) : null;
  if (!v || v.kind === "contract-error" || v.kind === "not-confirmed") {
    if (fee) say.push(`The network fee spent: ${fee}.`);
    const what =
      v?.kind === "contract-error"
        ? words(`That transaction reverted${at} with the contract's own error ${v.name}; that is not a change of the pool.`, `그 거래는 ${atKo}계약이 낸 ${v.name} 오류로 되돌려졌어요. 풀이 바뀐 탓은 아니에요.`)
        : v?.kind === "not-confirmed"
          ? words(`That transaction reverted${at}, but why is not confirmed: ${v.why}.`, `그 거래는 ${atKo}되돌려졌지만 까닭은 확인되지 않았어요. ${NOT_CONFIRMED_KO[v.why] ?? "까닭을 읽지 못했어요"}.`)
          : words(`That transaction reverted${at}.`, `그 거래는 ${atKo}되돌려졌어요.`);
    const why = fee ? [words(`Only the network fee was spent (${fee}).`, `네트워크 수수료(${feeKo})만 쓰였어요.`)] : [];
    return ok("why_tx", ctx, say, { what: [what], why, next: words("You can try again from a new card.", "새 카드에서 다시 해 볼 수 있어요.") });
  }
  say.push(`Nothing was swapped: the USDC stayed in the wallet${fee ? `, and only the network fee was spent (${fee})` : ""}.`);
  const name = namedPool(board, v.poolId);
  const ko = koPool(name);
  const what = [
    words(
      `That swap was cancelled${at}: nothing was swapped and the USDC stayed in the wallet${fee ? `; only the network fee was spent (${fee})` : ""}.`,
      `그 스왑은 ${atKo}취소됐어요. 바뀐 것은 없고 USDC는 지갑에 그대로 있어요${feeKo ? `. 네트워크 수수료(${feeKo})만 쓰였어요` : ""}.`,
    ),
  ];
  const why: Words[] = [
    v.kind === "pool-marked"
      ? words(
          `${name} was marked ${statusName(v.status)} when it ran, so GuardedSwap refused it inside the transaction (PoolNotOpen).`,
          `거래가 돌 때 ${topic(ko)} ${statusName(v.status)}로 표시돼 있어서 GuardedSwap이 거래 안에서 거절했어요(PoolNotOpen).`,
        )
      : words(
          `${name} had just changed: it was at change ${v.change} and Reactive had reported change ${v.reported}, so GuardedSwap refused it (PoolChangeNotReported).`,
          `${topic(ko)} 막 바뀐 참이었어요. 변화 ${v.change}까지 있었는데 Reactive는 변화 ${v.reported}까지만 알려서 GuardedSwap이 거절했어요(PoolChangeNotReported).`,
        ),
  ];
  const trace = await ctx.reads.trace(v.poolId).catch(() => null);
  const change = trace?.changes.find((c) => read.block !== null && c.change.block <= read.block) ?? null;
  if (change) {
    const w = changeWords(change, ctx.rehearsal !== null);
    say.push(...w.lines);
    why.push(w.why);
  }
  // The pool's state now, so that the answer cannot give the state it was cancelled on as today's.
  const now = board?.pools.find((x) => sameId(x.id, v.poolId));
  let next = words("To swap now, say the amount: the card quotes through an open pool.", "지금 바꾸시려면 금액을 말씀해 주세요. 카드가 열린 풀로 견적을 내요.");
  if (now && isOpenPool(now)) {
    why.push(words(`${name} is open again now.`, `${topic(ko)} 지금은 다시 열려 있어요.`, `state:${name}`));
    next = words("You can try the swap again: say the amount.", "다시 바꾸시려면 금액을 말씀해 주세요.");
  } else if (now) {
    const core = closedCore(now, board!.timestamp);
    why.push(words(`Now ${name} ${core.en}.`, `지금 ${topic(ko)} ${core.ko}.`, `state:${name}`));
  }
  return ok("why_tx", ctx, say, { what, why, next });
}
