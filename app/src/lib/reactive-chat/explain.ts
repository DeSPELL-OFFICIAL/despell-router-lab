import { words, type Words } from "./reply";
import { SCRIPTED_HELP } from "./scripted";

/*
  The server's own explanations, for a question of how the platform works whose model answer did not pass its check (or
  never came). Each says only what the platform's contract interface (reactive/platform-interface.md) says: no number,
  no time, no state of any pool, and nothing of the person's own.
*/

export type Topic = "reactive" | "platform" | "narrowed" | "test" | "open" | "help";

export const HELP = words(
  SCRIPTED_HELP,
  "USDC를 ETH로 바꾸는 견적과 카드를 띄우고, 내 풀을 한 걸음씩 안내하고, 풀이 왜 표시됐는지나 스왑이 왜 취소됐는지 체인에서 읽어 설명할 수 있어요.",
);

export const EXPLAIN: Record<Topic, Words> = {
  reactive: words(
    "Reactive Network watches the pools on one Uniswap v4 hook on Base Sepolia. When a pool's fee changes, a Reactive contract on Reactive Lasna hears it and, through a callback, marks that pool on PoolGuard on Base Sepolia. Quotes leave a marked pool out, and GuardedSwap refuses it.",
    "Reactive Network는 Base Sepolia에 있는 Uniswap v4 훅 하나의 풀들을 지켜봐요. 풀의 수수료가 바뀌면 Reactive Lasna의 계약이 그 변화를 듣고, 콜백으로 Base Sepolia의 PoolGuard에 그 풀을 표시해요. 표시된 풀은 견적에서 빠지고 GuardedSwap이 거절해요.",
  ),
  platform: words(
    "Anyone opens an ETH/USDC pool on one Uniswap v4 hook and sets its fee. When a fee changes, Reactive marks the pool on PoolGuard; quotes leave it out, and GuardedSwap refuses it in the same transaction as a swap. A Narrowed pool opens again by passing a test on chain that anyone can run; a Blocked pool does not, and only the platform's operator reopens it. Opening a pool and changing its fee each carry a small watch fee in ETH, which pays for Reactive's watch.",
    "누구나 Uniswap v4 훅 하나에 ETH/USDC 풀을 열고 수수료를 정해요. 수수료가 바뀌면 Reactive가 PoolGuard에 그 풀을 표시하고, 견적은 그 풀을 빼고 GuardedSwap은 스왑 거래 안에서 그 풀을 거절해요. Narrowed 풀은 누구나 보낼 수 있는 체인 위 시험을 통과하면 다시 열리고, Blocked 풀은 시험으로 열리지 않아 플랫폼 운영자만 다시 열 수 있어요. 풀을 열 때와 수수료를 바꿀 때마다 Reactive의 감시에 쓰이는 ETH 감시 수수료가 조금 함께 나가요.",
  ),
  narrowed: words(
    "Narrowed is the mark PoolGuard keeps on a pool after a change: quotes leave the pool out, and GuardedSwap refuses swaps through it. A new pool starts Narrowed too. Marks only tighten, so it opens by passing the test, or else only by the platform's operator.",
    "Narrowed는 변화가 있은 뒤 PoolGuard가 풀에 남기는 표시예요. 견적은 그 풀을 빼고, GuardedSwap은 그 풀로 가는 스왑을 거절해요. 새로 연 풀도 Narrowed로 시작하고, 표시는 조여지기만 해서 시험을 통과하거나, 그 밖에는 플랫폼 운영자만 열 수 있어요.",
  ),
  test: words(
    "The test is how a marked pool opens again: marks only tighten, so setting a fee back does not open it. It checks that Reactive has reported the pool's newest change, that the change is no longer fresh, that the fee is not above the test's limit, and that a small USDC to ETH to USDC trial fills both ways without losing too much. The trial is undone inside the same transaction, so it spends no tokens and changes nothing; anyone can run the test, paying only its gas. A Blocked pool does not open through the test: only the platform's operator reopens it.",
    "시험은 표시된 풀이 다시 열리는 길이에요. 표시는 조여지기만 해서 수수료를 되돌려도 열리지 않아요. 시험은 Reactive의 보고가 풀의 마지막 변화까지 와 있는지, 변화 뒤 충분히 조용한지, 수수료가 상한 안인지, 작은 USDC→ETH→USDC 시험 거래가 양쪽 모두 채워지고 손실이 작은지 보며, 시험 거래는 같은 거래 안에서 되돌려져 토큰이 쓰이지 않고 아무것도 바뀌지 않으며, 시험은 누구나 보낼 수 있고 보내는 쪽은 가스만 내요. Blocked 풀은 시험으로 열리지 않고 플랫폼 운영자만 다시 열 수 있어요.",
  ),
  open: words(
    "A pool opens on the pool owner's card: ask \"Open my pool\" and the card takes each step in order, opening the pool, adding a little liquidity, then passing the test. The wallet that opens a pool owns it, and only the owner changes its fee. A new pool starts Narrowed until it passes the test. Opening a pool and changing its fee each carry a small watch fee in ETH, which pays for Reactive's watch; the card shows it before the wallet does.",
    "풀은 풀 주인 카드에서 열어요. 「내 풀 열어줘」라고 하면 카드가 풀 열기, 유동성 조금 넣기, 시험 통과를 차례로 안내해요. 풀을 연 지갑이 그 풀의 주인이고 수수료는 주인만 바꿀 수 있으며, 새 풀은 시험을 통과할 때까지 Narrowed예요. 풀을 열 때와 수수료를 바꿀 때마다 Reactive의 감시에 쓰이는 ETH 감시 수수료가 조금 함께 나가고, 그 값은 카드에 먼저 나와요.",
  ),
  help: HELP,
};

/** What a question of how the platform works asks about; the platform as a whole when it names nothing else. */
export function topicOf(question: string): Topic {
  const q = question.toLowerCase();
  if (/what (?:can|do) you do|(?:뭐|뭘|무엇을) 할 수|\bsign|서명|승인/u.test(q)) return "help";
  if (/narrow/u.test(q)) return "narrowed";
  // Reopening a marked pool is the test's; "시험망" is the test network, as "테스트넷" is.
  if (/\btests?\b|\bre-?open|시험(?!\s*망)|테스트(?!\s*넷)|다시[^.?!]{0,12}열|재개/u.test(q)) return "test";
  if (/\bopen\b|열/u.test(q)) return "open";
  if (/reactive|리액티브|lasna|라스나/u.test(q)) return "reactive";
  return "platform";
}
