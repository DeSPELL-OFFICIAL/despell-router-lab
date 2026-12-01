import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import receipts from "@/lib/hsk-proof/fixtures/receipts.json";
import type { Hex, SwapCardValues } from "@/lib/hsk-chat/types";

/*
  The swap card from its button to its finished state: what it says was received
  is what the swap's receipt shows, not the simulation. Where the receipt does
  not show it, the card says what was expected.
*/

// The card's hooks, kept in call order across draws, so a press can be followed to the next draw.
const hooks = vi.hoisted(() => ({ cells: [] as { value: unknown }[], at: 0 }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const cell = (init: () => unknown) => (hooks.cells[hooks.at] ??= { value: init() });
  const useState = (init?: unknown) => {
    const c = cell(() => (typeof init === "function" ? (init as () => unknown)() : init));
    hooks.at += 1;
    return [c.value, (next: unknown) => void (c.value = typeof next === "function" ? (next as (v: unknown) => unknown)(c.value) : next)];
  };
  const useRef = (init?: unknown) => {
    const c = cell(() => ({ current: init }));
    hooks.at += 1;
    return c.value;
  };
  return { ...actual, useState, useRef };
});
const chain = vi.hoisted(() => ({ receipts: {} as Record<string, unknown>, sends: 0, hashes: [] as string[] }));
vi.mock("wagmi", () => ({
  useConnection: () => ({ chainId: 8453 }),
  useSwitchChain: () => ({ mutate: () => {}, isPending: false }),
  useSendTransaction: () => ({ mutateAsync: async () => chain.hashes[chain.sends++] }),
  usePublicClient: () => ({
    waitForTransactionReceipt: async ({ hash }: { hash: string }) => {
      const r = chain.receipts[hash];
      if (!r) throw new Error("timeout");
      return r;
    },
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      const r = chain.receipts[hash];
      if (!r) throw new Error("not found");
      return r;
    },
  }),
}));
vi.mock("@/lib/hsk-chat/checks", async (original) => ({ ...(await original<typeof import("@/lib/hsk-chat/checks")>()), checkSwap: () => ({ ok: true, problems: [] }) }));
const { SwapView } = await import("./cards");

const ACCOUNT = "0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee" as Hex;
const APPROVE = "0xe427906ce568fd6bb1f1b96649d9b5fa56aa659890405fd5538efedb6c20b860" as Hex;
const SWAP = "0x56d94e972ae42e3ba5bd85fd5a0c8f5d4638536b019f3ec72817d22366864277" as Hex;
const real = receipts as unknown as Record<string, { status: string; logs: unknown[] }>;
const mined = (hash: Hex, over: object = {}) => ({ ...real[hash], status: real[hash].status === "0x1" ? "success" : "reverted", ...over });
const tx = (n: number) => ({ to: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae" as Hex, data: `0x0${n}` as Hex, value: "0" });
// The simulation promised a little more than the swap gave (as it did on 1 December 2026).
const card = {
  kind: "swap_card",
  commitmentId: "c_1",
  chain: { id: 8453, name: "Base" },
  account: ACCOUNT,
  which: "bought",
  route: { vendor: "LI.FI", name: "LI.FI" },
  sends: { raw: "2000000", formatted: "2", token: "USDC" },
  receives: { raw: "1174810000000000", formatted: "0.00117481", token: "WETH" },
  minReceives: null,
  steps: [
    { kind: "approve", tx: tx(1), spender: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae", amount: "2" },
    { kind: "swap", tx: tx(2) },
  ],
  simulation: { status: "passed", block: "64619800", reason: null },
  builtAt: 4_000_000_000,
  badges: [],
  mode: { hsp: "live" },
} as unknown as SwapCardValues;
const confirmed = vi.fn();
let ctx = { account: ACCOUNT, reported: false, chatBusy: false, openWallet: () => {}, report: () => {}, confirmed } as never;

const alone = ctx;
let shown = card;
type SignCardEl = ReactElement<{ sign: { onSign: () => void }; outcome?: unknown; prerequisite?: { onClick: () => void } }>;
function draw() {
  hooks.at = 0;
  const tree = SwapView({ card: shown, ctx });
  const signCard = (function find(node: ReactNode): SignCardEl | null {
    if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null;
    if (!isValidElement<{ sign?: unknown; children?: ReactNode }>(node)) return null;
    return node.props.sign ? (node as never) : find(node.props.children);
  })(tree)!;
  return { signCard, html: renderToStaticMarkup(tree) };
}
const settle = () => new Promise((done) => setTimeout(done, 20));
async function pressSign() {
  draw().signCard.props.sign.onSign();
  await settle();
  return draw().html;
}

/** The row that says what arrived (or was expected), as text. */
const row = (html: string) => html.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").match(/(Received|Expected)[^]*?WETH( as simulated)?/u)?.[0] ?? null;

beforeEach(() => {
  ctx = alone;
  shown = card;
  hooks.cells.length = 0;
  chain.sends = 0;
  chain.hashes = [APPROVE, SWAP];
  chain.receipts = {};
  confirmed.mockReset();
});

describe("the finished swap card", () => {
  it("says what the receipt shows was received, not the simulation", async () => {
    chain.receipts = { [APPROVE]: mined(APPROVE), [SWAP]: mined(SWAP) };
    const html = await pressSign();
    expect(row(html)).toMatch(/^Received.*\+0\.00117429/u);
    expect(html).toContain("0.00117429");
    expect(html).not.toContain("as simulated");
    // What the receipt shows is WETH by its address, so it has that logo; no promise is here to say it for the simulation.
    expect(html.match(/<div class="ds-flow" data-row="received">.*?<\/div>/u)?.[0]).toContain('data-logo="weth"');
    expect(html.match(/<div class="ds-flow" data-row="receives">.*?<\/div>/u)?.[0]).not.toContain("data-logo");
    expect(confirmed).toHaveBeenCalledWith({ kind: "swap", chainId: 8453, hash: SWAP });
  });

  it("says what was expected, as simulated, where the receipt does not show the amount", async () => {
    for (const logs of [[], undefined, [{ address: "0x4200000000000000000000000000000000000006", topics: [], data: "0x" }]]) {
      hooks.cells.length = 0;
      chain.sends = 0;
      chain.receipts = { [APPROVE]: mined(APPROVE), [SWAP]: mined(SWAP, { logs }) };
      const html = await pressSign();
      expect(row(html), String(logs)).toMatch(/^Expected.*\+0\.00117481/u);
      expect(html).toContain("as simulated");
      expect(html).not.toContain("Received");
    }
  });

  it("gives the expected amount the promised token's logo only for that token, on the swap's own chain", async () => {
    const WETH = "0x4200000000000000000000000000000000000006";
    const promised = (address: string) => ({ ...(alone as object), commitment: { buy: { token: "WETH", address, decimals: 18 } } }) as never;
    const logo = async (c: never, over: Partial<SwapCardValues> = {}) => {
      hooks.cells.length = 0;
      chain.sends = 0;
      chain.receipts = { [APPROVE]: mined(APPROVE), [SWAP]: mined(SWAP, { logs: [] }) };
      ctx = c;
      shown = { ...card, ...over };
      const html = await pressSign();
      const at = (name: string) => html.match(new RegExp(`<div class="ds-flow" data-row="${name}">.*?</div>`, "u"))?.[0] ?? "";
      expect(at("expected")).toContain("as simulated");
      return ["receives", "expected"].map((r) => /data-logo="([a-z]+)"/u.exec(at(r))?.[1] ?? null);
    };
    expect(await logo(promised(WETH))).toEqual(["weth", "weth"]);
    expect(await logo(promised("0x00000000000000000000000000000000000000aa"))).toEqual([null, null]);
    expect(await logo(promised(WETH), { chain: { id: 1, name: "Base" } })).toEqual([null, null]);
    expect(await logo(promised(WETH), { receives: { ...card.receives!, token: "WETH2" } })).toEqual([null, null]);
    expect(await logo(alone)).toEqual([null, null]);
  });

  it("does not take the amount from a transaction mined in the swap's place, or from the approval", async () => {
    chain.receipts = { [APPROVE]: mined(APPROVE), [SWAP]: mined(SWAP, { transactionHash: `0x${"ab".repeat(32)}` }) };
    expect(row(await pressSign())).toMatch(/^Expected/u);
    // The approval's own receipt holds no output.
    hooks.cells.length = 0;
    chain.sends = 0;
    chain.receipts = { [APPROVE]: mined(APPROVE, { logs: real[SWAP].logs }), [SWAP]: mined(SWAP, { logs: [] }) };
    expect(row(await pressSign())).toMatch(/^Expected/u);
  });

  it("reads it when the receipt is checked again later", async () => {
    chain.receipts = { [APPROVE]: mined(APPROVE) };
    const waiting = await pressSign();
    expect(row(waiting)).toBeNull();
    chain.receipts[SWAP] = mined(SWAP);
    draw().signCard.props.prerequisite!.onClick();
    await settle();
    expect(row(draw().html)).toMatch(/^Received.*\+0\.00117429/u);
  });

  it("says nothing was received while it is not finished", async () => {
    chain.receipts = { [APPROVE]: mined(APPROVE), [SWAP]: mined(SWAP, { status: "reverted" }) };
    const html = await pressSign();
    expect(row(html)).toBeNull();
    expect(html).toContain("A transaction reverted.");
  });
});
