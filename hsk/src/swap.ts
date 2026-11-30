/*
  The swap card: the actual Base swap, signed by the person.

  After a buy it uses the route bought; after a partial or a refund, the best
  route the buyer's own check found. The comparison's calldata pays the public
  simulation address, so it is never reused: the route is fetched again with the
  person's address as sender and recipient, with a 0.5% slippage limit (Uniswap
  direct routes get a minimum of the simulated output less 0.5%).

  The steps are exactly: approve(spender, amount) for this swap's amount only,
  then the swap. They are simulated from the person's address at the latest
  block. `passed` requires: every call succeeds, exactly the sell amount of USDC
  leaves, no native coin leaves, and some WETH arrives at the person's address.
  The card enables signing only on `passed` and re-runs this before sending.
*/

import { getAddress, type Address, type Hex } from "viem";
import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH } from "./constants.ts";
import type { BuyerCheck } from "./buyer.ts";
import { swapRouteFor } from "./buyer.ts";
import type { MarketDeps } from "./seller.ts";
import { measureRoute, routeCalls, type Measurement, type RouteLeg } from "./simulate.ts";
import { amountView, untrusted, type AmountView, type Untrusted } from "./units.ts";
import type { VerdictKind } from "./verdict.ts";
import { quoteOneVendor, uniswapDirectRoute, uniswapFeeOf, type QuoteLeg, type RouteCandidate, type Vendor } from "./vendors.ts";

export const SWAP_SLIPPAGE = 0.005;

export type SwapStep = { readonly kind: "approve" | "swap"; readonly tx: { readonly to: Address; readonly data: Hex; readonly value: string }; readonly spender?: Address; readonly amount?: string };

export type SwapCard = {
  readonly kind: "swap_card";
  readonly chain: { readonly id: number; readonly name: string };
  readonly account: Address;
  readonly which: "bought" | "best_found";
  readonly route: { readonly vendor: Vendor; readonly name: string };
  readonly sends: AmountView;
  readonly receives: AmountView | null;
  readonly minReceives: AmountView | null;
  readonly steps: readonly SwapStep[];
  readonly simulation: { readonly status: "passed" | "failed"; readonly block: "latest"; readonly reason: Untrusted | null };
  /** Unix seconds; the card asks again when this is older than 30 seconds at signing time. */
  readonly builtAt: number;
};

export type SwapFailure = "no_route" | "vendor_unavailable";

function stepsOf(leg: RouteLeg, route: RouteCandidate): SwapStep[] {
  const [approve, swap] = routeCalls(leg, route);
  return [
    { kind: "approve", tx: { to: approve!.to, data: approve!.data, value: "0" }, spender: getAddress(route.spender ?? route.to), amount: leg.sellAmount.toString() },
    { kind: "swap", tx: { to: swap!.to, data: swap!.data, value: swap!.value.toString() } },
  ];
}

function passed(m: Measurement, sellAmount: bigint): boolean {
  return m.kind === "ok" && m.out > 0n && m.sent === sellAmount;
}

function reasonOf(m: Measurement, sellAmount: bigint): Untrusted | null {
  if (m.kind === "ok") {
    if (m.out === 0n) return untrusted("no WETH arrives at this address");
    if (m.sent !== sellAmount) return untrusted("the route does not spend exactly the sell amount");
    return null;
  }
  return untrusted(m.reason);
}

export async function buildSwapCard(
  input: { readonly check: BuyerCheck; readonly verdict: VerdictKind; readonly account: Address; readonly sellAmount: bigint },
  deps: MarketDeps & { readonly quoteOne?: typeof quoteOneVendor },
): Promise<{ ok: true; card: SwapCard } | { ok: false; error: SwapFailure }> {
  const picked = swapRouteFor(input.check, input.verdict);
  if (!picked) return { ok: false, error: "no_route" };
  const account = getAddress(input.account);
  const leg: QuoteLeg = { chainId: BASE_CHAIN_ID, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: input.sellAmount, taker: account };
  const simLeg: RouteLeg = { from: account, sellToken: BASE_USDC.address, buyToken: BASE_WETH.address, sellAmount: input.sellAmount };
  const measure = deps.measure ?? ((l: RouteLeg, r: RouteCandidate, b: bigint | "latest") => measureRoute(deps.rpc, l, r, b));
  const now = Math.floor((deps.now ?? Date.now)() / 1000);

  let route: RouteCandidate;
  let minOut: bigint | null = null;
  const vendor = picked.row.vendor;
  if (vendor === "Uniswap v3") {
    const fee = uniswapFeeOf(picked.row.name);
    if (fee === null) return { ok: false, error: "no_route" };
    // Measure once with no minimum to learn the output, then set the minimum 0.5% under it.
    const probe = await measure(simLeg, uniswapDirectRoute(leg, "swap", fee), "latest");
    if (probe.kind === "ok" && probe.out > 0n) minOut = probe.out - (probe.out * BigInt(Math.round(SWAP_SLIPPAGE * 10_000))) / 10_000n;
    route = uniswapDirectRoute(leg, "swap", fee, minOut ?? 0n);
    if (minOut === null) {
      // The person cannot run this route right now (no USDC, say): show the failed simulation, never a zero minimum.
      return {
        ok: true,
        card: {
          kind: "swap_card",
          chain: { id: BASE_CHAIN_ID, name: "Base" },
          account,
          which: picked.which,
          route: { vendor, name: picked.row.name },
          sends: amountView(input.sellAmount, BASE_USDC),
          receives: null,
          minReceives: null,
          steps: [],
          simulation: { status: "failed", block: "latest", reason: reasonOf(probe, input.sellAmount) },
          builtAt: now,
        },
      };
    }
  } else {
    try {
      route = await (deps.quoteOne ?? quoteOneVendor)(vendor, leg, "swap", { ...deps.vendorOptions, slippage: SWAP_SLIPPAGE });
    } catch {
      return { ok: false, error: "vendor_unavailable" };
    }
  }

  const sim = await measure(simLeg, route, "latest");
  const ok = passed(sim, input.sellAmount);
  return {
    ok: true,
    card: {
      kind: "swap_card",
      chain: { id: BASE_CHAIN_ID, name: "Base" },
      account,
      which: picked.which,
      route: { vendor, name: picked.row.name },
      sends: amountView(input.sellAmount, BASE_USDC),
      receives: sim.kind === "ok" && sim.out > 0n ? amountView(sim.out, BASE_WETH) : null,
      minReceives: minOut !== null ? amountView(minOut, BASE_WETH) : null,
      // Steps are returned even when the simulation failed, so the card can show what it would sign; it stays off.
      steps: stepsOf(simLeg, route),
      simulation: { status: ok ? "passed" : "failed", block: "latest", reason: ok ? null : reasonOf(sim, input.sellAmount) },
      builtAt: now,
    },
  };
}
