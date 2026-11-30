import { describe, expect, it } from "vitest";
import { buildTools, handleChat } from "./chat-server";
import { flowState } from "./flow";
import { chatLimits } from "./guard";
import type { HskUIMessage } from "./messages";
import { makeChatModel } from "./model";
import type { RunTool } from "./types";
import { wethPending } from "./weth";

/*
  The demo gives WETH. Someone who asks for ETH is told so and asked before any card appears; the request is never
  quietly turned into WETH.
*/

let n = 0;
const said = (role: "user" | "assistant", text: string): HskUIMessage => ({ id: `m${++n}`, role, parts: [{ type: "text", text }] });

describe("asking for ETH", () => {
  it("is pending until the person was told it is WETH and answered", () => {
    const ask = said("user", "Swap 5 USDC to ETH on Base");
    const told = said("assistant", "This demo gives WETH, not ETH. Go ahead with WETH?");
    expect(wethPending([ask])).toBe(true);
    expect(wethPending([ask, told])).toBe(true);
    expect(wethPending([ask, told, said("user", "Yes")])).toBe(false);
    expect(wethPending([ask, told, said("user", "No, thanks")])).toBe(true);
    // An answer that never mentioned WETH told them nothing.
    expect(wethPending([ask, said("assistant", "Sure!"), said("user", "Yes")])).toBe(true);
    // Asking again for ETH starts over; asking for WETH is plain.
    expect(wethPending([ask, told, said("user", "Yes"), said("user", "now 5 USDC into ETH로")])).toBe(true);
    expect(wethPending([said("user", "Swap 4 USDC to WETH on Base")])).toBe(false);
    expect(wethPending([said("user", "How do you know a route is really the best one?")])).toBe(false);
  });

  it("opens no tool while it is pending, so no card can appear", async () => {
    const calls: string[] = [];
    const run: RunTool = async (name) => (calls.push(name), { ok: false, error: "x", message: "x" });
    const res = await handleChat({ messages: [said("user", "Swap 5 USDC to ETH on Base")] }, { model: makeChatModel({ kind: "stub" }), runTool: run, limits: chatLimits({}) });
    expect(res.status).toBe(200);
    await res.text();
    expect(calls).toEqual([]);
  });

  it("refuses any buy token but WETH instead of passing it on", async () => {
    const calls: string[] = [];
    const run: RunTool = async (name) => (calls.push(name), { ok: false, error: "x", message: "x" });
    const tools = buildTools({ flow: () => flowState([]), scene: "good", account: null, runTool: run });
    const exec = tools.seller_commitment!.execute as unknown as (i: unknown) => Promise<unknown>;
    for (const buyToken of ["ETH", "eth", "cbBTC", "0x0000000000000000000000000000000000000000"]) {
      expect(await exec({ sellToken: "USDC", buyToken, amount: "5", chainId: 8453 })).toMatchObject({ ok: false, error: "weth_only" });
    }
    expect(calls).toEqual([]);
    await exec({ sellToken: "USDC", buyToken: "WETH", amount: "5", chainId: 8453 });
    expect(calls).toEqual(["seller_commitment"]);
  });
});
