import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { explorerTx } from "./cards";
import { ConfirmedLine, placeConfirmation } from "./hsk-chat";

/*
  Explorer links open in an automated browser (Blockscout for Base and HashKey Chain), and a confirmed swap or record
  adds one line to the chat log that the page writes itself: no model call, nothing sent to the server.
*/

const HASH = `0x${"ab".repeat(32)}` as const;

describe("confirmed lines", () => {
  it("links Base and HashKey Chain transactions to their Blockscout explorers", () => {
    expect(explorerTx(8453, HASH)).toBe(`https://base.blockscout.com/tx/${HASH}`);
    expect(explorerTx(177, HASH)).toBe(`https://hsk.blockscout.com/tx/${HASH}`);
    // The HSP payment, its registration and the settlement.
    expect(explorerTx(11155111, HASH)).toBe(`https://sepolia.etherscan.io/tx/${HASH}`);
    const settled = renderToStaticMarkup(<ConfirmedLine line={{ kind: "settle", chainId: 11155111, hash: HASH }} />);
    expect(settled).toContain("Fee settled");
    expect(settled).toContain(`href="https://sepolia.etherscan.io/tx/${HASH}"`);
  });

  it("draws a confirmed swap or record as a short line with its transaction", () => {
    const swap = renderToStaticMarkup(<ConfirmedLine line={{ kind: "swap", chainId: 8453, hash: HASH }} />);
    expect(swap).toContain("Swap confirmed on Base");
    expect(swap).toContain(`href="https://base.blockscout.com/tx/${HASH}"`);
    const record = renderToStaticMarkup(<ConfirmedLine line={{ kind: "record", chainId: 177, hash: HASH }} />);
    expect(record).toContain("Verdict recorded on HashKey Chain");
    expect(record).toContain(`href="https://hsk.blockscout.com/tx/${HASH}"`);
  });

  it("makes no link for a chain it does not know, instead of guessing one", () => {
    expect(explorerTx(1, HASH)).toBeNull();
    const html = renderToStaticMarkup(<ConfirmedLine line={{ kind: "swap", chainId: 1, hash: HASH }} />);
    expect(html).toContain("Swap confirmed");
    expect(html).not.toContain("href");
  });

  it("puts a confirmed line after the message that is last when it confirms, once per transaction", () => {
    const one = placeConfirmation([], { kind: "swap", chainId: 8453, hash: HASH }, 4);
    expect(one).toEqual([{ kind: "swap", chainId: 8453, hash: HASH, after: 4 }]);
    // The same transaction confirmed again (a late receipt, a re-render) adds nothing and does not move the line.
    expect(placeConfirmation(one, { kind: "swap", chainId: 8453, hash: HASH }, 9)).toBe(one);
  });
});
