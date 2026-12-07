import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, hexToBytes, toFunctionSelector, type Hex, type PublicClient } from "viem";
import { CIRCUIT_ABI, CircuitRefusedError, verifyCircuit } from "./xlayer-eval";
import { xLayer } from "viem/chains";
import { describe, expect, it } from "vitest";
import { packPins, OUTPUT_COUNT, unpackPins } from "@despell-lab/xlayer/src/bits.ts";
import { judge, type JudgmentInput } from "@despell-lab/xlayer/src/rule.ts";
import { SELECTOR, TAPED_OUT as XLAYER_TAPED_OUT } from "@despell-lab/xlayer/src/onchain.ts";
import { CIRCUIT, deploymentFrom, evaluateLocally, parseDeployment, TAPED_OUT, type CircuitDeployment } from "./circuit";
import { EVAL_ABI, judgeOnXLayer } from "./xlayer-eval";

const DEPLOYMENT: CircuitDeployment = { processor: "0x1111111111111111111111111111111111111111", circuitId: 7n };

/** A probation pool with every probe fact passing: probation, fast lane. */
const INPUT: JudgmentInput = {
  stage: "probation",
  changes: new Set(),
  operatorBlocked: false,
  decision: null,
  fullReview: false,
  adminHandleRestrict: false,
  tokenPermissionsClear: true,
  family: "uniswap_v3",
  probe: { lossUnderReflexLine: true, hiddenLossWithinOpenLimit: true, sellNotReverted: true, codeHashMatches: true },
  cardFresh: true,
  amountWithinCap: true,
};

describe("verifyCircuit", () => {
  /** A fake processor: answers circuitInfo and netlist, or fails the way it is told to. */
  type Fail =
    | "revert"
    | "empty"
    | "rate-limit"
    | "internal-reverted-text"
    | "internal-limit-text"
    | "internal-text-as-data"
    | "internal-with-revert-data";
  function node(answer: { info?: readonly [bigint, bigint, bigint, bigint]; netlist?: Hex; fail?: Fail }) {
    const transport = custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method === "eth_chainId") return "0xc4";
        if (method !== "eth_call") throw new Error(`unexpected ${method}`);
        if (answer.fail === "revert") throw Object.assign(new Error("execution reverted"), { code: 3, data: "0x" });
        if (answer.fail === "empty") return "0x";
        if (answer.fail === "rate-limit") throw Object.assign(new Error("rate limited"), { code: -32005 });
        // -32603 is an internal error: viem reports it as a revert when it carries a message, but only revert data
        // (or code 3) is the chain answering.
        if (answer.fail === "internal-reverted-text") throw Object.assign(new Error("execution reverted"), { code: -32603 });
        if (answer.fail === "internal-limit-text") throw Object.assign(new Error("request limit reached, try again"), { code: -32603 });
        // Some nodes put text where revert data goes; viem passes it through as `raw`. Text is not revert data.
        if (answer.fail === "internal-text-as-data") throw Object.assign(new Error("execution reverted"), { code: -32603, data: "execution reverted" });
        if (answer.fail === "internal-with-revert-data") throw Object.assign(new Error("execution reverted"), { code: -32603, data: "0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000a6e6f2063697263756974000000000000000000000000000000000000000000" });
        const [call] = params as [{ data: Hex }];
        const { functionName } = decodeFunctionData({ abi: CIRCUIT_ABI, data: call.data });
        if (functionName === "circuitInfo") return encodeFunctionResult({ abi: CIRCUIT_ABI, functionName, result: answer.info ?? [27n, 5n, 0n, 157n] });
        if (functionName === "netlist") return encodeFunctionResult({ abi: CIRCUIT_ABI, functionName, result: answer.netlist ?? CIRCUIT.netlistHex });
        throw new Error(`unexpected ${functionName}`);
      },
    });
    return createPublicClient({ chain: xLayer, transport }) as PublicClient;
  }

  it("passes the circuit taped out from the committed netlist", async () => {
    await expect(verifyCircuit(node({}), DEPLOYMENT)).resolves.toBeUndefined();
  });

  it("refuses another circuit: different pins or gates, or a different netlist", async () => {
    await expect(verifyCircuit(node({ info: [14n, 5n, 0n, 46n] }), DEPLOYMENT)).rejects.toMatchObject({ problem: "wrong-circuit" });
    const other = `${CIRCUIT.netlistHex.slice(0, -2)}${CIRCUIT.netlistHex.endsWith("ff") ? "00" : "ff"}` as Hex;
    await expect(verifyCircuit(node({ netlist: other }), DEPLOYMENT)).rejects.toMatchObject({ problem: "wrong-circuit" });
  });

  it("calls code 3, revert data or an empty answer 'not found'", async () => {
    for (const fail of ["revert", "empty", "internal-with-revert-data"] as const) {
      await expect(verifyCircuit(node({ fail }), DEPLOYMENT), fail).rejects.toMatchObject({ problem: "not-found" });
    }
  });

  it("leaves a rate limit or an internal error (-32603) without hex revert data as a network failure", async () => {
    for (const fail of ["rate-limit", "internal-reverted-text", "internal-limit-text", "internal-text-as-data"] as const) {
      const error = await verifyCircuit(node({ fail }), DEPLOYMENT).catch((e: unknown) => e);
      expect(error, fail).not.toBeInstanceOf(CircuitRefusedError);
    }
  });

  it("uses the selectors xlayer/src/onchain.ts uses", () => {
    expect(toFunctionSelector(CIRCUIT_ABI[1])).toBe(`0x${SELECTOR.netlist}`);
    expect(toFunctionSelector(CIRCUIT_ABI[2])).toBe(`0x${SELECTOR.circuitInfo}`);
  });
});

describe("the committed netlist", () => {
  it("is the 157-NAND pool judgment circuit and evaluates to the rule's judgment", () => {
    expect(CIRCUIT.nand).toBe(157);
    expect(CIRCUIT.nIn).toBe(27);
    expect(evaluateLocally(INPUT).judgment).toEqual(judge(INPUT));
  });
});

describe("parseDeployment", () => {
  it("needs a valid processor address and a positive circuit id", () => {
    expect(parseDeployment(undefined, undefined)).toBeNull();
    expect(parseDeployment("0x1111111111111111111111111111111111111111", "0")).toBeNull();
    expect(parseDeployment("0x1234", "7")).toBeNull();
    expect(parseDeployment("0x1111111111111111111111111111111111111111", " 7 ")).toEqual(DEPLOYMENT);
  });
});

describe("deploymentFrom", () => {
  it("is the X Layer mainnet tape-out unless both settings override it", () => {
    expect(TAPED_OUT).toEqual({ processor: "0x3A49E01c0080FF9F99B5Df164e7ac27941836603", circuitId: 1n });
    // The same tape-out xlayer/ names (its README records the transactions).
    expect(TAPED_OUT).toEqual({ processor: XLAYER_TAPED_OUT.processor, circuitId: BigInt(XLAYER_TAPED_OUT.circuitId) });
    expect(deploymentFrom(undefined, undefined)).toEqual(TAPED_OUT);
    expect(deploymentFrom("0x1111111111111111111111111111111111111111", "7")).toEqual(DEPLOYMENT);
  });

  it("keeps the tape-out when a setting is missing or mistyped, so the check is never turned off", () => {
    expect(deploymentFrom("0x1111111111111111111111111111111111111111", undefined)).toEqual(TAPED_OUT);
    expect(deploymentFrom("", "")).toEqual(TAPED_OUT);
    expect(deploymentFrom("0x1234", "7")).toEqual(TAPED_OUT);
  });
});

describe("judgeOnXLayer", () => {
  it("calls TapeOut's eval(uint256,bytes), the selector xlayer/src/onchain.ts uses", () => {
    expect(toFunctionSelector(EVAL_ABI[0])).toBe(`0x${SELECTOR.eval}`);
  });

  it("refuses an answer whose stage code is 5–7 as not a judgment", async () => {
    const transport = custom({
      async request({ method }: { method: string }) {
        if (method === "eth_blockNumber") return "0x10";
        if (method === "eth_chainId") return "0xc4";
        if (method === "eth_call") return encodeFunctionResult({ abi: EVAL_ABI, functionName: "eval", result: "0x06" });
        throw new Error(`unexpected ${method}`);
      },
    });
    const client = createPublicClient({ chain: xLayer, transport }) as PublicClient;
    await expect(judgeOnXLayer(client, DEPLOYMENT, INPUT)).rejects.toMatchObject({ problem: "not-a-judgment" });
  });

  it("packs the input bits, reads the output bits back, and decodes the judgment", async () => {
    const seen: { id?: bigint; inputs?: Hex } = {};
    // A fake X Layer node that evaluates the committed netlist for the packed inputs it is sent.
    const transport = custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method === "eth_blockNumber") return "0x10";
        if (method === "eth_chainId") return "0xc4";
        if (method === "eth_call") {
          const [call] = params as [{ data: Hex }];
          const { args } = decodeFunctionData({ abi: EVAL_ABI, data: call.data });
          seen.id = args[0];
          seen.inputs = args[1];
          const vector = unpackPins(hexToBytes(args[1]), 27);
          expect(vector).toBe(evaluateLocally(INPUT).vector);
          const outputs = evaluateLocally(INPUT).outputs;
          return encodeFunctionResult({ abi: EVAL_ABI, functionName: "eval", result: `0x${Buffer.from(packPins(outputs, OUTPUT_COUNT)).toString("hex")}` });
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    const client = createPublicClient({ chain: xLayer, transport }) as PublicClient;
    const answer = await judgeOnXLayer(client, DEPLOYMENT, INPUT);
    expect(seen.id).toBe(7n);
    expect(answer.judgment).toEqual({ stage: "probation", lane: "fast" });
    expect(answer.block).toBe(16n);
  });
});
