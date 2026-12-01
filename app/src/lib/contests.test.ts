import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTESTS, getContest } from "./contests";

/** The README files a visitor of the repository meets: the one at the top, and the app's if it has one. */
const readmes = ["../../../README.md", "../../README.md"].map((p) => new URL(p, import.meta.url)).filter((u) => existsSync(u)).map((u) => ({ name: u.pathname.split("/").slice(-2).join("/"), text: readFileSync(u, "utf8") }));

/** Names of the other hackathons and their folders. They live here only. */
const OTHERS = /reactive|x[ -]?layer|tapeout|ethglobal|coinmarketcap|\bcmc\b|giwa|agentic markets/iu;

describe("contests", () => {
  it("lists the four hackathons once each", () => {
    expect(CONTESTS.map((c) => c.slug)).toEqual(["reactive", "xlayer", "ethglobal", "cmc"]);
    expect(new Set(CONTESTS.map((c) => c.folder)).size).toBe(CONTESTS.length);
  });

  it("are not named in the READMEs, which are about the HSP entry only", () => {
    expect(readmes.length).toBeGreaterThan(0);
    for (const { name, text } of readmes) {
      expect(text, name).not.toMatch(OTHERS);
      for (const c of CONTESTS) for (const word of [c.hackathon, c.pitch, c.folder]) expect(text, `${name}: ${word}`).not.toContain(word);
    }
    // The one at the top says what it covers, and that there is more in the repository, without naming it.
    expect(readmes[0].text).toContain("covers the HSP entry only");
    expect(readmes[0].text).toContain("other DeSpell experiments");
  });

  it("throws on an unknown slug", () => {
    expect(() => getContest("nope" as never)).toThrow(/Unknown contest/);
  });
});
