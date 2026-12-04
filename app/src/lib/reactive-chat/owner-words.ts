import { fmtFee } from "@/lib/swap/format";
import { isUnreported, type Pool } from "@/lib/reactive/board";
import { FAIR_FEE, HIGH_FEE, type Now, type Outcome, type OwnerFacts, type StepId } from "@/lib/reactive/owner";
import { koAge } from "./reply";

/*
  The owner's path in Korean, beside the English the card shows (lib/reactive/owner.ts): the same steps, the same test
  outcomes, the same reasons to wait, read from the same values.
*/

export const STEP_TITLE_KO: Record<StepId, string> = {
  open: "내 풀 열기",
  liquidity: "유동성 조금 넣기",
  "first-test": "시험 통과하기",
  raise: `수수료를 ${fmtFee(HIGH_FEE)}로 올리기`,
  mark: "Reactive의 표시 기다리기",
  refuse: "이 풀로 스왑 시도하기",
  restore: `수수료를 ${fmtFee(FAIR_FEE)}로 되돌리기`,
  retest: "시험 다시 통과하기",
};

export const STEP_WHAT_KO: Record<StepId, string> = {
  open: "이 지갑이 주인인 ETH/USDC 풀을 열어요. 처음에는 Narrowed라서 아직 이 풀로는 스왑되지 않아요.",
  liquidity: "ETH를 조금 넣어요. 언제든 다시 뺄 수 있어요.",
  "first-test": "한 거래 안에서 시험 거래를 해 보고, 통과하면 PoolGuard가 풀을 열어요. 누구나 보낼 수 있어요.",
  raise: "거래하는 사람이 서명하기 전에 알아야 할 변화예요.",
  mark: "훅의 이벤트를 Reactive Lasna가 보고, 콜백이 Base Sepolia에 표시를 써요. 하실 일은 없어요.",
  refuse: "GuardedSwap이 거래 안에서 표시를 읽기 때문에 스왑이 통과하지 못해요.",
  restore: "되돌리는 것도 변화예요. 표시는 조여지기만 해서 풀은 Narrowed로 남아요.",
  retest: "조용한 시간이 지나면 같은 시험으로 다시 열려요.",
};

export const OUTCOME_KO: Record<Outcome, string> = {
  Passed: "시험이 통과해요",
  UnknownPool: "이 풀은 감시하는 훅에서 열린 풀이 아니에요",
  AlreadyOpen: "풀이 이미 열려 있어요",
  OperatorOnly: "풀이 Blocked라서 PoolGuard의 주인만 열 수 있어요",
  NotReported: "Reactive가 가장 새 변화를 아직 알리지 않았어요",
  NotStable: "가장 새 변화가 아직 너무 최근이에요",
  FeeTooHigh: "수수료가 시험이 받는 상한보다 높아요",
  NoLiquidity: "시험 거래가 채워지지 않았어요. 유동성을 넣어 주세요",
  LossTooHigh: "시험 거래의 손실이 너무 커요",
  TrialFailed: "시험 거래가 실패했어요",
  Unknown: "시험이 이 페이지가 모르는 답을 냈어요",
};

const MARK_WAIT_KO = "Reactive가 아직 표시를 쓰지 않았어요";

/** `testWait` (owner.ts) in Korean: why the test cannot pass right now, or null when it would. */
export function koTestWait(f: Pick<OwnerFacts, "preview" | "now">, pool: Pool): string | null {
  const p = f.preview;
  if (!p) return "시험을 읽는 중이에요";
  if (p.outcome === "Passed") return null;
  if (isUnreported(pool) || p.outcome === "NotReported") return "Reactive가 가장 새 변화를 알리기를 기다리고 있어요";
  if (p.outcome === "NotStable") return p.retryAt !== null && p.retryAt > f.now ? `조용한 시간이 ${koAge(p.retryAt - f.now)} 남았어요` : "조용한 시간이 거의 끝났어요";
  return OUTCOME_KO[p.outcome];
}

/** The wait `ownerNow` gave, in Korean. */
export function koWait(now: Now, f: Pick<OwnerFacts, "preview" | "now">, pool: Pool | null): string | null {
  if (now.kind !== "step" || now.wait === null) return null;
  if (now.step === "mark" || !pool) return MARK_WAIT_KO;
  return koTestWait(f, pool) ?? now.wait;
}
