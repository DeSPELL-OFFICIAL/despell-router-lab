/*
  The swap card: the actual Base swap, signed by the person.

  After a buy it uses the route bought; after a partial or a refund, the best
  route the buyer's own check found. The comparison's calldata pays the public
  simulation address, so it is never reused: the route is fetched again with the
  person's address as sender and recipient, with a 0.5% slippage limit (Uniswap
  direct routes get a minimum of the simulated output less 0.5%).

  The steps are exactly: approve(spender, amount) for this swap's amount only,
  then the swap. The route must call, and be approved to, the vendor's own
  router (vendors.ts VENDOR_CONTRACTS). The steps are simulated from the
  person's address at the latest block. `passed` requires: every call
  succeeds, exactly the sell amount of USDC leaves, no native coin leaves, and
  the WETH arriving at the person's address is at least 98% of what this same
  route gave in the same-block comparison (a route that suddenly gives much
  less is not signed). The card enables signing only on `passed` and re-runs
  this before sending.
*/

import { getAddress, type Address, type Hex } from "viem";
import { BASE_CHAIN_ID, BASE_USDC, BASE_WETH } from "./constants.ts";
import type { BuyerCheck } from "./buyer.ts";
import { swapRouteFor } from "./buyer.ts";
import type { MarketDeps } from "./seller.ts";
import { measureRoute, routeCalls, type Measurement, type RouteLeg } from "./simulate.ts";
import { amountView, untrusted, type AmountView, type Untrusted } from "./units.ts";
import type { VerdictKind } from "./verdict.ts";
import { quoteOneVendor, uniswapDirectRoute, uniswapFeeOf, vendorContractAllowed, type QuoteLeg, type RouteCandidate, type Vendor } from "./vendors.ts";

export const SWAP_SLIPPAGE = 0.005;
/** The swap must receive at least this share (bps) of what the route gave at block N in the comparison. */
export const SWAP_FLOOR_OF_COMPARED_BPS = 9_800n;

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
  /** What this route gave in the same-block comparison, and the floor the swap must reach. */
  readonly compared: { readonly block: string; readonly out: AmountView; readonly floor: AmountView };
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

function passed(m: Measurement, sellAmount: bigint, floor: bigint): boolean {
  return m.kind === "ok" && m.out > 0n && m.out >= floor && m.sent === sellAmount;
}

function reasonOf(m: Measurement, sellAmount: bigint, floor: bigint): Untrusted | null {
  if (m.kind === "ok") {
    if (m.out === 0n) return untrusted("no WETH arrives at this address");
    if (m.out < floor) return untrusted("the route now gives less than 98% of what it gave in the comparison");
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
  if (!picked || picked.row.out === null) return { ok: false, error: "no_route" };
  const comparedOut = BigInt(picked.row.out);
  const floor = (comparedOut * SWAP_FLOOR_OF_COMPARED_BPS) / 10_000n;
  const compared = { block: input.check.blockNumber, out: amountView(comparedOut, BASE_WETH), floor: amountView(floor, BASE_WETH) };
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
    if (probe.kind === "ok" && probe.out > 0n) {
      // The on-chain minimum is the simulated output less 0.5%, and never below the comparison floor.
      const slipped = probe.out - (probe.out * BigInt(Math.round(SWAP_SLIPPAGE * 10_000))) / 10_000n;
      minOut = slipped > floor ? slipped : floor;
    }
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
          compared,
          steps: [],
          simulation: { status: "failed", block: "latest", reason: reasonOf(probe, input.sellAmount, floor) },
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
  // The vendor quote already passed this check; repeat it here, where the person's money is at stake.
  if (!vendorContractAllowed(BASE_CHAIN_ID, route.vendor, route.to) || (route.spender && !vendorContractAllowed(BASE_CHAIN_ID, route.vendor, route.spender))) {
    return { ok: false, error: "vendor_unavailable" };
  }

  const sim = await measure(simLeg, route, "latest");
  const ok = passed(sim, input.sellAmount, floor);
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
      compared,
      // Steps are returned even when the simulation failed, so the card can show what it would sign; it stays off.
      steps: stepsOf(simLeg, route),
      simulation: { status: ok ? "passed" : "failed", block: "latest", reason: ok ? null : reasonOf(sim, input.sellAmount, floor) },
      builtAt: now,
    },
  };
}
