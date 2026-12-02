import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  HttpRequestError,
  MethodNotFoundRpcError,
  parseAbi,
  parseAbiParameters,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { simulateCalls } from "viem/actions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canSign } from "@/components/sign-card/sign-card";
import { wethWithdrawalEvent } from "./abi";
import { BASE_SEPOLIA, GIWA_SEPOLIA, maxAmountIn, nativeCoin, SWAP_CHAINS, swapChain, targets, tokenIn, wrappedNative, X_LAYER_ID, X_LAYER_SWAP } from "./chains";
import { decodePlan } from "./decode";
import { freshCheckFor, RECHECK_GATE_GONE, type RecheckGate } from "./fresh-check";
import { buildPlan, type Quote, type SwapPlan, type WalletState } from "./plan";
import { readQuote, receivedFromReceipt, simulatePlan, type Simulation } from "./read";
import { runSigning, type SignDeps } from "./sign-loop";
import { cardView, NO_CONTEST_CHECK, type CardState, type ContestGate } from "./view";

vi.mock("viem/actions", async (importOriginal) => ({ ...(await importOriginal<typeof import("viem/actions")>()), simulateCalls: vi.fn() }));

/*
  The X Layer mainnet card: USD₮0 -> OKB through the official Uniswap v3
  WOKB/USD₮0 0.05% pool. The shared plan tests (plan.test.ts) run every
  forged-plan check on this chain too; these pin what is X Layer's own: the
  addresses, the amount cap, QuoterV2, the words on the card, and the page's
  check read again before each transaction.
*/

const X = X_LAYER_SWAP;
const ACCOUNT: Address = getAddress("0x1111111111111111111111111111111111111111");
const NOW = 1_795_700_000;
const ONE = 1_000_000n; // 1 USD₮0
const OUT = 11_557_285_722_720_993n; // QuoterV2 on 2026-12-02 for 1 USD₮0, in OKB wei

const quote = (amountIn: bigint, expectedOut = OUT): Quote => ({ chainId: X_LAYER_ID, amountIn, expectedOut, block: 77_452_660n, at: NOW * 1000, lpFee: 500 });
const wallet: WalletState = { account: ACCOUNT, usdcBalance: 25_000_000n, erc20Allowance: 0n };
const passed = (plan: SwapPlan): Simulation => ({ ok: true, planId: plan.id, block: 77_452_661n, ethDelta: plan.expectedOut, usdcDelta: -plan.amountIn, gas: 233_290n, gasPrice: 20_000_000n });
const stateFor = (plan: SwapPlan): CardState => ({
  chain: X,
  amountIn: plan.amountIn,
  quote: plan.quote,
  quoteError: null,
  account: ACCOUNT,
  balances: { usdc: 25_000_000n, eth: 10n ** 16n },
  plan,
  simulation: passed(plan),
  phase: { kind: "idle" },
  gate: NO_CONTEST_CHECK,
});

describe("X Layer chain record", () => {
  it("lists the official Uniswap v3 deployment and USD₮0, and nothing else to send to", () => {
    // Uniswap v3 X Layer deployments page and OKX's USDT0 FAQ (sources in chains.ts).
    expect(X.id).toBe(196);
    expect(X.tokenIn).toEqual({ address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", symbol: "USD₮0", decimals: 6, label: "USD₮0" });
    expect(X.native).toEqual({ symbol: "OKB", decimals: 18 });
    expect(X.wrapped).toBe("0xe538905cf8410324e03A5A23C1c177a474D59b2b");
    expect(X.factory).toBe("0x4B2ab38DBF28D31D467aA8993f6c2585981D6804");
    expect(X.swapRouter02).toBe(getAddress("0x4f0c28f5926afda16bf2506d5d9e57ea190f9bca"));
    expect(X.quoterV2).toBe(getAddress("0xd1b797d92d87b688193a2b976efc8d577d204343"));
    expect(X.pool).toEqual({ address: "0xe3BE6A0137f1b0602Fc1a4841686f43B340a5082", fee: 500 });
    expect(targets(X)).toEqual([X.tokenIn.address, X.swapRouter02]);
    expect(SWAP_CHAINS).toContain(X);
    expect(swapChain(196)).toBe(X);
    // Uniswap v3 sorts a pool's tokens by address: USD₮0 is token0, WOKB token1 (as the pool reports).
    expect(BigInt(X.tokenIn.address) < BigInt(X.wrapped)).toBe(true);
  });

  // fmtUsdc and fmtEth format 6 and 18 decimals; USD₮0 and OKB must stay those.
  it("sells a 6-decimal token for an 18-decimal coin", () => {
    expect(tokenIn(X).decimals).toBe(6);
    expect(nativeCoin(X).decimals).toBe(18);
  });

  it("offers 1, 5 and 20 USD₮0, the first by default, none above the cap", () => {
    expect(X.amounts).toEqual([1_000_000n, 5_000_000n, 20_000_000n]);
    expect(X.maxAmountIn).toBe(20_000_000n);
    expect(maxAmountIn(X)).toBe(20_000_000n);
    for (const a of X.amounts) expect(a <= X.maxAmountIn).toBe(true);
  });

  it("leaves the test networks as they were", () => {
    expect(tokenIn(BASE_SEPOLIA)).toBe(BASE_SEPOLIA.usdc);
    expect(tokenIn(GIWA_SEPOLIA)).toBe(GIWA_SEPOLIA.usdc);
    expect(nativeCoin(BASE_SEPOLIA).symbol).toBe("ETH");
    expect(wrappedNative(GIWA_SEPOLIA)).toBe(GIWA_SEPOLIA.weth);
    expect(wrappedNative(X)).toBe(X.wrapped);
    expect(maxAmountIn(BASE_SEPOLIA)).toBeNull();
    expect(maxAmountIn(GIWA_SEPOLIA)).toBeNull();
  });
});

describe("X Layer plan", () => {
  const SR02 = parseAbi([
    "function multicall(uint256 deadline, bytes[] data)",
    "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)",
    "function unwrapWETH9(uint256 amountMinimum, address recipient)",
  ]);
  const ERC20 = parseAbi(["function approve(address spender, uint256 amount)"]);

  it("approves exactly the amount to SwapRouter02, then swaps into WOKB and unwraps OKB to the signer", () => {
    const plan = buildPlan({ chain: X, quote: quote(ONE), wallet, nowSec: NOW });
    expect(plan.steps.map((s) => [s.kind, s.tx.to, s.tx.value])).toEqual([
      ["approve", X.tokenIn.address, 0n],
      ["swap", X.swapRouter02, 0n],
    ]);
    expect(decodeFunctionData({ abi: ERC20, data: plan.steps[0].tx.data }).args).toEqual([X.swapRouter02, ONE]);
    const { args } = decodeFunctionData({ abi: SR02, data: plan.steps[1].tx.data });
    const [deadline, inner] = args as unknown as [bigint, Hex[]];
    expect(deadline).toBe(BigInt(NOW + 15 * 60));
    const swap = decodeFunctionData({ abi: SR02, data: inner[0] });
    const unwrap = decodeFunctionData({ abi: SR02, data: inner[1] });
    const minOut = (OUT * 9950n) / 10_000n;
    expect(swap.args).toEqual([
      { tokenIn: X.tokenIn.address, tokenOut: X.wrapped, fee: 500, recipient: "0x0000000000000000000000000000000000000002", amountIn: ONE, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n },
    ]);
    expect(unwrap.args).toEqual([minOut, ACCOUNT]);
  });

  it("refuses to build a plan above 20 USD₮0, and builds one at 20", () => {
    expect(() => buildPlan({ chain: X, quote: quote(20_000_001n), wallet, nowSec: NOW })).toThrow("20.000001 USD₮0 is above the X Layer limit of 20 USD₮0");
    expect(buildPlan({ chain: X, quote: quote(20_000_000n, OUT * 20n), wallet, nowSec: NOW }).amountIn).toBe(20_000_000n);
  });

  // A forged plan for more than the cap, approval and swap alike, is not shown as signable.
  it("stops a plan whose bytes swap more than the cap", () => {
    const plan = buildPlan({ chain: X, quote: quote(20_000_000n, OUT * 20n), wallet, nowSec: NOW });
    const big = 21_000_000n;
    const minOut = (OUT * 21n * 9950n) / 10_000n;
    const swap = encodeFunctionData({
      abi: SR02,
      functionName: "exactInputSingle",
      args: [{ tokenIn: X.tokenIn.address, tokenOut: X.wrapped, fee: 500, recipient: "0x0000000000000000000000000000000000000002", amountIn: big, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }],
    });
    const unwrap = encodeFunctionData({ abi: SR02, functionName: "unwrapWETH9", args: [minOut, ACCOUNT] });
    const forged: SwapPlan = {
      ...plan,
      steps: [
        { kind: "approve", tx: { to: X.tokenIn.address, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [X.swapRouter02, big] }), value: 0n } },
        { kind: "swap", tx: { to: X.swapRouter02, data: encodeFunctionData({ abi: SR02, functionName: "multicall", args: [BigInt(plan.deadline), [swap, unwrap]] }), value: 0n } },
      ],
    };
    expect(() => decodePlan(X, forged.steps)).toThrow("swap of 21 USD₮0, above the X Layer limit of 20 USD₮0");
    const v = cardView(stateFor(forged));
    expect(v.check).toMatchObject({ tone: "stop", title: "These transactions do not match the card" });
    expect(canSign({ ...v, sign: { simulation: v.simulation, onSign: () => {} } })).toBe(false);
  });

  it("says USD₮0 → OKB on mainnet, through the WOKB/USD₮0 pool, in every line", () => {
    const plan = buildPlan({ chain: X, quote: quote(ONE), wallet, nowSec: NOW });
    const v = cardView(stateFor(plan));
    expect(v.title).toBe("USD₮0 → OKB");
    expect(v.scope).toBe("· X Layer");
    expect(v.status).toEqual({ text: "Mainnet", accent: false });
    expect(v.route).toEqual({ label: "Uniswap v3 · WOKB/USD₮0", note: "fee 0.05%" });
    expect(v.sends).toEqual({ amount: "−1", token: "USD₮0", note: "you have 25" });
    expect(v.receives).toEqual({ amount: "+0.01155728", token: "OKB", note: "min 0.01149949" });
    // 233,290 gas at 0.02 gwei, rounded down to 8 places.
    expect(v.cost.total).toBe("0.00000466 OKB gas");
    expect(v.cost.items).toContainEqual({ label: "Pool fee 0.05%", value: "0.0005 USD₮0" });
    expect(v.check.tone).toBe("ok");
    expect(v.check.items).toBe("· min received · goes to your address · approves 1 USD₮0 only");
    const rows = Object.fromEntries(v.check.detail ?? []);
    expect(rows["Chain"]).toBe("X Layer · 196");
    expect(rows["Sign 1/2"]).toBe(`USD₮0.approve: SwapRouter02 0x4f0C…9bcA may spend 1 USD₮0`);
    expect(rows["Sign 2/2"]).toMatch(/^SwapRouter02 0x4f0C…9bcA: 1 USD₮0 → at least 0\.01149949 OKB to your address 0x1111…1111, by \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/u);
    expect(rows["Value"]).toBe("0 OKB in every transaction");
    expect(rows["Simulated"]).toBe("−1 USD₮0 · +0.01155728 OKB · block 77452661");
  });

  it("names USD₮0 and OKB when the wallet is short", () => {
    const plan = buildPlan({ chain: X, quote: quote(ONE), wallet: { ...wallet, usdcBalance: 693_190n }, nowSec: NOW });
    const short = cardView({ ...stateFor(plan), balances: { usdc: 693_190n, eth: 10n ** 16n } });
    expect(short.check).toMatchObject({ tone: "stop", title: "Not enough USD₮0", items: "· you have 0.69319, the swap needs 1" });
    const noGas = cardView({ ...stateFor(plan), balances: { usdc: 25_000_000n, eth: 1n } });
    expect(noGas.check).toMatchObject({ tone: "stop", title: "Not enough OKB for gas" });
  });

  it("keeps the test networks' words", () => {
    const giwa = buildPlan({ chain: GIWA_SEPOLIA, quote: { ...quote(10_000_000n), chainId: GIWA_SEPOLIA.id, lpFee: 3000 }, wallet, nowSec: NOW });
    const v = cardView({ ...stateFor(giwa), chain: GIWA_SEPOLIA });
    expect(v.title).toBe("USDC → ETH");
    expect(v.status.text).toBe("Test network");
    expect(v.route.label).toBe("Uniswap v3 · WETH/USDC (Mock)");
  });
});

describe("readQuote on X Layer", () => {
  function client(calls: unknown[]) {
    return {
      getBlockNumber: async () => 77_452_660n,
      simulateContract: async (req: unknown) => {
        calls.push(req);
        return { result: [OUT, 1n, 1, 87_051n] };
      },
    } as unknown as PublicClient;
  }

  it("asks QuoterV2 for the listed pool's tokens and fee at the block it read", async () => {
    const calls: unknown[] = [];
    const q = await readQuote(client(calls), X, ONE);
    expect(q).toMatchObject({ chainId: 196, amountIn: ONE, expectedOut: OUT, block: 77_452_660n, lpFee: 500 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      address: X.quoterV2,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn: X.tokenIn.address, tokenOut: X.wrapped, amountIn: ONE, fee: 500, sqrtPriceLimitX96: 0n }],
      blockNumber: 77_452_660n,
    });
  });

  it("does not quote above the cap", async () => {
    const calls: unknown[] = [];
    await expect(readQuote(client(calls), X, 20_000_001n)).rejects.toThrow("20.000001 USD₮0 is above the X Layer limit of 20 USD₮0");
    expect(calls).toHaveLength(0);
  });
});

describe("simulatePlan on X Layer", () => {
  const plan = buildPlan({ chain: X, quote: quote(ONE), wallet, nowSec: NOW });
  const client = { getBlockNumber: async () => 77_452_661n, getGasPrice: async () => 20_000_000n } as unknown as PublicClient;
  const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const result = (usdc: bigint, okb: bigint) => ({
    results: [
      { status: "success", gasUsed: 53_341n },
      { status: "success", gasUsed: 143_684n },
    ],
    assetChanges: [
      { token: { address: NATIVE, symbol: "ETH" }, value: { diff: okb } },
      { token: { address: X.tokenIn.address.toLowerCase(), symbol: "USD₮0" }, value: { diff: usdc } },
    ],
  });
  beforeEach(() => {
    vi.mocked(simulateCalls).mockReset();
  });

  it("passes when exactly the amount of USD₮0 leaves and at least the minimum of OKB arrives", async () => {
    vi.mocked(simulateCalls).mockResolvedValue(result(-ONE, OUT) as never);
    const sim = await simulatePlan(client, X, plan);
    expect(sim).toMatchObject({ ok: true, usdcDelta: -ONE, ethDelta: OUT, gas: 197_025n, block: 77_452_661n });
    expect(vi.mocked(simulateCalls).mock.calls[0][1]).toMatchObject({ account: ACCOUNT, blockNumber: 77_452_661n, traceAssetChanges: true });
  });

  it("fails, naming USD₮0 or OKB, when the simulated movements differ from the card", async () => {
    vi.mocked(simulateCalls).mockResolvedValue(result(-2n * ONE, OUT) as never);
    expect(await simulatePlan(client, X, plan)).toMatchObject({ ok: false, reason: "Simulation moved -2000000 USD₮0 units, the card says -1000000" });
    vi.mocked(simulateCalls).mockResolvedValue(result(-ONE, plan.minOut - 1n) as never);
    expect(await simulatePlan(client, X, plan)).toMatchObject({ ok: false, reason: "Simulation receives less OKB than the minimum on the card" });
  });

  // X Layer's own RPCs refuse eth_simulateV1; that must close the card, not open it. viem's own simulateCalls here.
  it("fails closed when the RPC refuses the simulation", async () => {
    const real = await vi.importActual<typeof import("viem/actions")>("viem/actions");
    vi.mocked(simulateCalls).mockImplementation(real.simulateCalls);
    const methods: string[] = [];
    const refusing = {
      ...client,
      request: async ({ method }: { method: string }) => {
        methods.push(method);
        throw Object.assign(new Error('The method "eth_simulateV1" does not exist / is not available.'), { code: -32601 });
      },
    } as unknown as PublicClient;
    const sim = await simulatePlan(refusing, X, plan);
    expect(methods).toContain("eth_simulateV1");
    expect(sim.ok).toBe(false);
    if (!sim.ok) expect(sim.reason).toMatch(/^Simulation could not run: /u);
  });

  // Several simulation RPCs (simulation-rpcs.ts): each runs the whole simulation on its own block.
  const rpc = (block: bigint, gasPrice = 20_000_000n, onBlock?: () => void) =>
    ({
      getBlockNumber: async () => {
        onBlock?.();
        return block;
      },
      getGasPrice: async () => gasPrice,
    }) as unknown as PublicClient;

  it("simulates whole on the next RPC when one refuses, at that RPC's own block", async () => {
    const refusing = rpc(77_452_661n);
    const serving = rpc(77_452_663n, 21_000_000n);
    vi.mocked(simulateCalls).mockImplementation(async (c) => {
      if (c === refusing) throw new MethodNotFoundRpcError(new Error("rpc method is not whitelisted"));
      return result(-ONE, OUT) as never;
    });
    const sim = await simulatePlan([refusing, serving], X, plan);
    expect(sim).toMatchObject({ ok: true, block: 77_452_663n, gasPrice: 21_000_000n });
    expect(vi.mocked(simulateCalls).mock.calls.map(([c, p]) => [c, p.blockNumber])).toEqual([
      [refusing, 77_452_661n],
      [serving, 77_452_663n],
    ]);
  });

  it("does not ask another RPC when the simulation ran and failed: that is the chain's answer", async () => {
    vi.mocked(simulateCalls).mockResolvedValue(result(-2n * ONE, OUT) as never);
    const sim = await simulatePlan([rpc(77_452_661n), rpc(77_452_663n)], X, plan);
    expect(sim).toMatchObject({ ok: false, block: 77_452_661n, reason: "Simulation moved -2000000 USD₮0 units, the card says -1000000" });
    expect(vi.mocked(simulateCalls)).toHaveBeenCalledTimes(1);
  });

  it("fails closed when every simulation RPC failed, asking a rate-limited one again after each wait", async () => {
    vi.useFakeTimers();
    try {
      let asked = 0;
      const limited = {
        getBlockNumber: async () => {
          asked++;
          throw new HttpRequestError({ url: "https://xlayer.drpc.org", status: 429 });
        },
        getGasPrice: async () => 20_000_000n,
      } as unknown as PublicClient;
      const refusing = rpc(77_452_661n);
      vi.mocked(simulateCalls).mockRejectedValue(new MethodNotFoundRpcError(new Error("rpc method is not whitelisted")));
      const pending = simulatePlan([limited, refusing], X, plan);
      await vi.runAllTimersAsync();
      const sim = await pending;
      expect(asked).toBe(3);
      expect(sim.ok).toBe(false);
      if (!sim.ok) expect(sim.reason).toMatch(/^Simulation could not run: /u);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("receivedFromReceipt on X Layer", () => {
  const receipt = (logs: Partial<Log>[]) => ({ logs }) as unknown as TransactionReceipt;
  const withdrawal = (address: Address, src: Address, wad: bigint): Partial<Log> => ({
    address,
    topics: encodeEventTopics({ abi: wethWithdrawalEvent, eventName: "Withdrawal", args: { src } }) as Log["topics"],
    data: encodeAbiParameters(parseAbiParameters("uint256"), [wad]),
  });

  it("reads the OKB the router unwrapped from WOKB", () => {
    expect(receivedFromReceipt(X, receipt([withdrawal(X.wrapped, X.swapRouter02, OUT)]))).toBe(OUT);
  });

  it("ignores a withdrawal by someone else or from another token", () => {
    expect(receivedFromReceipt(X, receipt([withdrawal(X.wrapped, ACCOUNT, OUT)]))).toBeNull();
    expect(receivedFromReceipt(X, receipt([withdrawal(GIWA_SEPOLIA.weth, X.swapRouter02, OUT)]))).toBeNull();
  });
});

describe("the page's check, read again before each transaction", () => {
  const plan = buildPlan({ chain: X, quote: quote(ONE), wallet, nowSec: NOW });

  function deps(freshCheck: SignDeps["freshCheck"]) {
    const sent: Hex[] = [];
    let block = 100n;
    const d: SignDeps = {
      simulate: async () => passed(plan),
      send: async (tx) => {
        sent.push(tx.data);
        return `0x${String(sent.length).padStart(64, "0")}` as Hex;
      },
      wait: async (hash) => ({ receipt: { status: "success", blockNumber: (block += 1n), transactionHash: hash, logs: [] } as unknown as TransactionReceipt, replacement: null }),
      nonceOf: async () => 1,
      stopReason: () => null,
      freshCheck,
      onPhase: () => {},
      nowMs: () => NOW * 1000,
      sleep: async () => {},
    };
    return { d, sent };
  }

  it("is read before the approval and again before the swap", async () => {
    let reads = 0;
    const gate = async (): Promise<ContestGate> => {
      reads += 1;
      return { state: "ok" };
    };
    const { d, sent } = deps(freshCheckFor(() => gate, undefined));
    expect((await runSigning(plan, d)).kind).toBe("done");
    expect(reads).toBe(2);
    expect(sent).toHaveLength(2);
  });

  it("stops before the swap when it holds after the approval", async () => {
    const answers: ContestGate[] = [{ state: "ok" }, { state: "hold", title: "Pool judgment: next blocked" }];
    const { d, sent } = deps(freshCheckFor(() => async () => answers.shift()!, undefined));
    expect(await runSigning(plan, d)).toEqual({ kind: "stopped", step: 1, reason: "held: Pool judgment: next blocked" });
    expect(sent).toHaveLength(1);
  });

  it("stops before the first transaction while it is still pending, or when it cannot be read", async () => {
    const pending = deps(freshCheckFor(() => async () => ({ state: "pending", label: "the circuit" }), undefined));
    expect(await runSigning(plan, pending.d)).toEqual({ kind: "stopped", step: 0, reason: "waiting for the circuit" });
    expect(pending.sent).toHaveLength(0);
    const failing = deps(freshCheckFor(() => async () => Promise.reject(new Error("X Layer did not answer")), undefined));
    const r = await runSigning(plan, failing.d);
    expect(r).toMatchObject({ kind: "stopped", step: 0 });
    if (r.kind === "stopped") expect(r.reason).toContain("X Layer did not answer");
    expect(failing.sent).toHaveLength(0);
  });

  it("runs the pool check after an open gate, and neither when the page gave none", async () => {
    const order: string[] = [];
    const both = freshCheckFor(
      () => async () => (order.push("gate"), { state: "ok" }),
      async () => (order.push("pools"), "test pool A was left out of the route"),
    );
    expect(await both!()).toBe("test pool A was left out of the route");
    expect(order).toEqual(["gate", "pools"]);
    const held = freshCheckFor(() => async () => ({ state: "hold", title: "held" }), async () => (order.push("pools again"), null));
    expect(await held!()).toBe("held: held");
    expect(order).not.toContain("pools again");
    expect(freshCheckFor(() => undefined, undefined)).toBeUndefined();
  });

  // The page may hand the card a new function while it signs (a re-render with a new closure). The swap must be
  // checked with that one, not with the one the run started with.
  it("asks the page's latest function before each transaction", async () => {
    const asked: string[] = [];
    let current: RecheckGate = async () => (asked.push("first"), { state: "ok" });
    const d = deps(freshCheckFor(() => current, undefined));
    const send = d.d.send;
    d.d.send = async (tx) => {
      const hash = await send(tx);
      current = async () => (asked.push("second"), { state: "hold", title: "Pool judgment: next blocked" });
      return hash;
    };
    expect(await runSigning(plan, d.d)).toEqual({ kind: "stopped", step: 1, reason: "held: Pool judgment: next blocked" });
    expect(asked).toEqual(["first", "second"]);
    expect(d.sent).toHaveLength(1);
  });

  it("stops when the page took its check away after the approval", async () => {
    let current: RecheckGate | undefined = async () => ({ state: "ok" });
    const d = deps(freshCheckFor(() => current, undefined));
    const send = d.d.send;
    d.d.send = async (tx) => {
      const hash = await send(tx);
      current = undefined;
      return hash;
    };
    expect(await runSigning(plan, d.d)).toEqual({ kind: "stopped", step: 1, reason: RECHECK_GATE_GONE });
    expect(d.sent).toHaveLength(1);
  });
});
