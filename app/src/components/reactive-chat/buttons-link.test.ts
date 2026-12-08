import { describe, expect, it } from "vitest";
import { BUTTONS_PATH, buttonsTarget } from "./buttons-link";

describe("the old ways into the button page", () => {
  it("send /reactive#pool to the button page's My pool, and ?view=buttons to the button page", () => {
    expect(BUTTONS_PATH).toBe("/reactive/buttons");
    expect(buttonsTarget("", "#pool")).toBe("/reactive/buttons#pool");
    expect(buttonsTarget("?view=buttons", "#pool")).toBe("/reactive/buttons#pool");
    expect(buttonsTarget("?view=buttons", "")).toBe("/reactive/buttons");
    expect(buttonsTarget("?view=buttons&x=1", "")).toBe("/reactive/buttons");
  });

  it("leave the chat where it is otherwise", () => {
    for (const [search, hash] of [["", ""], ["?view=chat", ""], ["", "#swap"], ["?x=buttons", ""]]) expect(buttonsTarget(search, hash), `${search}${hash}`).toBeNull();
  });
});
