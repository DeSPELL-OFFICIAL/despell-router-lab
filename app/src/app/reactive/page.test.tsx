import { describe, expect, it } from "vitest";

describe("/reactive's description", () => {
  // A time is shown only where it was measured (the proof page); the description is fixed text, so it names none.
  it("names no time from change to mark", async () => {
    const page = await import("./page");
    const description = String(page.metadata.description);
    expect(description).toContain("marked on-chain");
    expect(description).not.toMatch(/second|\d\s?s\b|instant/iu);
  }, 60_000);
});

describe("/reactive/buttons", () => {
  it("is described as the button page, with no time from change to mark", async () => {
    const page = await import("./buttons/page");
    const description = String(page.metadata.description);
    expect(String(page.metadata.title)).toContain("Buttons");
    expect(description).toContain("without the chat");
    expect(description).not.toMatch(/second|\d\s?s\b|instant/iu);
  }, 60_000);
});
