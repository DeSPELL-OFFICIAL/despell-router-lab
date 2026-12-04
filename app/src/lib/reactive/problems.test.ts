import { describe, expect, it } from "vitest";
import { notEnoughEth, notEnoughUsdc, problemOf } from "./problems";

const wrapped = (name: string, message: string) => Object.assign(new Error("outer"), { cause: Object.assign(new Error(message), { name }) });

describe("what went wrong, and the one thing to do next", () => {
  it.each([
    ["declined", Object.assign(new Error("User rejected the request."), { code: 4001 })],
    ["no-gas", wrapped("InsufficientFundsError", "insufficient funds for gas * price + value")],
    ["wrong-network", wrapped("ChainMismatchError", "The current chain of the wallet (id: 1) does not match the target chain")],
    ["rpc", wrapped("HttpRequestError", "HTTP request failed. Status: 429")],
    ["rpc", new Error("Failed to fetch")],
    ["rpc", wrapped("TimeoutError", "The request took too long to respond.")],
  ] as const)("%s", (kind, error) => {
    for (const doing of ["reading", "signing"] as const) {
      const p = problemOf(error, doing);
      expect(p.kind).toBe(kind);
      expect(p.next.length).toBeGreaterThan(10);
    }
  });
  it("never claims nothing was sent when it cannot know", () => {
    expect(problemOf(new Error("Failed to fetch"), "signing").next).toContain("If your wallet shows a transaction");
    expect(problemOf(new Error("something else"), "signing")).toMatchObject({ kind: "other", title: "something else" });
    expect(problemOf(new Error("something else"), "signing").next).toContain("Check your wallet's activity");
    expect(problemOf("plain text", "reading").title).toBe("plain text");
  });
  it("points at a faucet when a test coin is missing", () => {
    expect(notEnoughUsdc("3", "10")).toMatchObject({ kind: "no-usdc", link: { href: "https://faucet.circle.com" } });
    expect(notEnoughEth("0", "0.0003")).toMatchObject({ kind: "no-gas" });
    expect(problemOf(new Error("insufficient funds"), "signing").link?.href).toContain("faucet");
  });
});
