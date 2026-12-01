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
