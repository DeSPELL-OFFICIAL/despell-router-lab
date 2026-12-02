import { describe, expect, it } from "vitest";
import { generalLine } from "./general-line";

describe("the line under an answer that read nothing", () => {
  it("says the model's words were set aside only when it wrote some", () => {
    expect(generalLine({ replaced: false })).toBe("Not read from the chain: a general answer from the model.");
    expect(generalLine({ replaced: true, reasons: ["no-answer"], explained: "narrowed" })).toBe("Not read from the chain: the model gave no answer, and this is the chat's own line.");
    for (const g of [{ replaced: true }, { replaced: true, reasons: ["state"] }, { replaced: true, reasons: ["language", "promise"], explained: "platform" as const }])
      expect(generalLine(g)).toBe("Not read from the chain: the model's words were set aside, and this is the chat's own line.");
  });
});
