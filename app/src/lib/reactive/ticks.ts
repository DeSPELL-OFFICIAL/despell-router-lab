/*
  Uniswap's tick arithmetic, exactly as on chain (v4-core TickMath and
  v4-periphery LiquidityAmounts), for adding ETH-only liquidity just above
  the pool's price.
*/

export const MIN_TICK = -887_272;
export const MAX_TICK = 887_272;
const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;

const RATIOS: readonly bigint[] = [
  0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n,
  0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n,
  0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n,
  0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n,
  0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n,
  0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n,
  0x48a170391f7dc42444e8fa2n,
];

/** TickMath.getSqrtPriceAtTick. */
export function sqrtPriceAtTick(tick: number): bigint {
  const abs = Math.abs(tick);
  if (!Number.isInteger(tick) || abs > MAX_TICK) throw new Error(`tick ${tick}`);
  let price = abs & 1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n;
  RATIOS.forEach((ratio, i) => {
    if (abs & (2 << i)) price = (price * ratio) >> 128n;
  });
  if (tick > 0) price = MAX_UINT256 / price;
  return (price + 0xffffffffn) >> 32n;
}

/** LiquidityAmounts.getLiquidityForAmount0: the liquidity `amount0` buys between two prices. */
export function liquidityForAmount0(sqrtA: bigint, sqrtB: bigint, amount0: bigint): bigint {
  const [lo, hi] = sqrtA < sqrtB ? [sqrtA, sqrtB] : [sqrtB, sqrtA];
  return (amount0 * ((lo * hi) / Q96)) / (hi - lo);
}

/**
 * What removing `liquidity` between two prices gives back at `sqrtPrice`, without fees (SqrtPriceMath, rounded down as
 * a removal is): currency0 above the price, currency1 below it.
 */
export function amountsForLiquidity(sqrtPrice: bigint, sqrtA: bigint, sqrtB: bigint, liquidity: bigint): { amount0: bigint; amount1: bigint } {
  const [lo, hi] = sqrtA < sqrtB ? [sqrtA, sqrtB] : [sqrtB, sqrtA];
  const p = sqrtPrice < lo ? lo : sqrtPrice > hi ? hi : sqrtPrice;
  const amount0 = ((liquidity << 96n) * (hi - p)) / hi / p;
  const amount1 = (liquidity * (p - lo)) / Q96;
  return { amount0, amount1 };
}

/** How many tick spacings wide the position is. */
export const RANGE_SPACINGS = 10;

/**
 * The range for ETH-only liquidity: from the first multiple of the spacing strictly above the current tick. At prices
 * below its range a position is all currency0, which is ETH.
 */
export function ethOnlyRange(tick: number, tickSpacing: number): { tickLower: number; tickUpper: number } {
  const tickLower = (Math.floor(tick / tickSpacing) + 1) * tickSpacing;
  const tickUpper = tickLower + RANGE_SPACINGS * tickSpacing;
  if (tickUpper > MAX_TICK) throw new Error("the pool's price is too high for a range above it");
  return { tickLower, tickUpper };
}
