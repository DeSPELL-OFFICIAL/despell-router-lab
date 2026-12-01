import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WagmiProvider } from "wagmi";
import { makeWagmiConfig } from "@/components/wallet/config";
import { NO_TXS, type PayIo, type PayPhase, type Prepared } from "@/lib/hsk-chat/payment-steps";
import type { Hex, OffersCard, PaymentCard } from "@/lib/hsk-chat/types";

/*
  The payment card drawn in a phase it only reaches with a wallet: the amount
  it shows is the one that is signed, and the amount it reports as paid is the
  one its steps ended with.
*/

const forced = vi.hoisted(() => ({ phase: null as unknown, submit: vi.fn() }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  // The card's phase is its only state that starts as { kind: "idle" } without more.
  const useState = (init?: unknown) => (forced.phase && (init as { kind?: string } | undefined)?.kind === "idle" ? [forced.phase, () => {}] : (actual.useState as (i?: unknown) => unknown)(init));
  return { ...actual, useState };
});
vi.mock("@/lib/hsk-chat/payment-steps", async (original) => ({ ...(await original<typeof import("@/lib/hsk-chat/payment-steps")>()), submitPayment: forced.submit }));
const { PaymentView } = await import("./cards");

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const ESCROW = A(0xe5);
const BUYER = A(0xb1);
const card = {
  kind: "hsp_payment",
  commitmentId: "c_1",
  flowId: "f_1",
  orderId: `0x${"01".repeat(32)}`,
  price: { usd: "0.10" },
  payTo: ESCROW,
  settlement: { chainId: 11155111, name: "Ethereum Sepolia", network: "sepolia", token: A(0xc0), decimals: 6 },
  router: { address: A(7), signature: null, status: "verified" },
  mode: { hsp: "live", contracts: { settlement: "deployed", record177: "deployed" } },
  badges: [],
} as unknown as PaymentCard;
const offers = { commitmentId: "c_1", expiresAt: 4_000_000_000, router: { address: A(7) }, fee: { raw: "100000", formatted: "0.1", token: "USDC", paidVia: "HSP" } } as unknown as OffersCard;
// `formatted` says something else on purpose: the card reads the base units.
const prep: Prepared = {
  payTo: ESCROW,
  payer: BUYER,
  amount: { raw: "100021", formatted: "0.1", token: "USDC" },
  typedData: {
    domain: { name: "USDC", version: "2", chainId: 11155111, verifyingContract: A(0xc0) },
    types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }] },
    primaryType: "TransferWithAuthorization",
    message: { from: BUYER, to: ESCROW, value: "100021" },
  },
  balanceSufficient: true,
};

type Reported = { amountRaw?: string; flowId?: string };
function draw(over: { paidRaw?: string; reported?: boolean; report?: (r: Reported) => void } = {}) {
  let tree: ReactNode = null;
  function Probe() {
    tree = PaymentView({ card, ctx: { reported: over.reported ?? false, paidRaw: over.paidRaw, chatBusy: false, openWallet: () => {}, report: over.report ?? (() => {}), account: BUYER, commitment: offers } });
    return tree;
  }
  const html = renderToStaticMarkup(
    <WagmiProvider config={makeWagmiConfig()}>
      <QueryClientProvider client={new QueryClient()}>
        <Probe />
      </QueryClientProvider>
    </WagmiProvider>,
  );
  return { html, tree: tree as ReactNode };
}

/** The payment card's button, as an element. */
function payButtonOf(node: ReactNode): ReactElement<{ onClick: () => void; "data-do": string }> | null {
  if (Array.isArray(node)) return node.map(payButtonOf).find(Boolean) ?? null;
  if (!isValidElement<{ children?: ReactNode; "data-action"?: string }>(node)) return null;
  if (node.props["data-action"] === "pay") return node as never;
  return payButtonOf(node.props.children);
}

beforeEach(() => {
  forced.phase = null;
  forced.submit.mockReset();
});

describe("the amount on the payment card", () => {
  it("is the prepared one before signing and before submitting, not the fee", () => {
    const phases: PayPhase[] = [
      { kind: "prepared", prep },
      { kind: "confirm", prep, confirmed: { payTo: ESCROW, payer: BUYER, amountRaw: "100021" } },
    ];
    for (const phase of phases) {
      forced.phase = phase;
      const { html } = draw();
      expect(html.match(/<strong class="hsk-amount">([^<]*)</u)?.[1], phase.kind).toBe("0.100021 test USDC");
      expect(html).toContain("HSP’s amount for 0.10 USD");
    }
    expect(draw().html).toContain("Check once more: 0.100021 test USDC");
  });

  it("is the paid one afterwards, from the steps or from the conversation", () => {
    forced.phase = { kind: "paid", txs: NO_TXS, amountRaw: "100021" } satisfies PayPhase;
    expect(draw().html).toContain("0.100021 test USDC");
    forced.phase = null;
    expect(draw({ reported: true, paidRaw: "100021" }).html).toContain("0.100021 test USDC");
    expect(draw({ reported: true }).html).not.toContain("hsk-amount");
  });
});

describe("what the payment card reports", () => {
  it("is the amount its steps ended with, and none where they did not say", async () => {
    for (const amountRaw of ["100021", "99000", null]) {
      forced.phase = { kind: "confirm", prep, confirmed: { payTo: ESCROW, payer: BUYER, amountRaw: "100021" } } satisfies PayPhase;
      forced.submit.mockImplementation(async (io: PayIo) => io.paid(amountRaw));
      const told: Reported[] = [];
      const button = payButtonOf(draw({ report: (r) => void told.push(r) }).tree);
      expect(button?.props["data-do"]).toBe("submit");
      button!.props.onClick();
      await vi.waitFor(() => expect(told).toHaveLength(1));
      expect(told[0].flowId).toBe("f_1");
      expect(told[0].amountRaw).toBe(amountRaw ?? undefined);
    }
  });
});
