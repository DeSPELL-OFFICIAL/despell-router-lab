/* Where the button page (swap, My pool, the pools board) lives, now that /reactive is the chat alone. */

export const BUTTONS_PATH = "/reactive/buttons";

/** Where an old link into the button page now goes (/reactive#pool, /reactive?view=buttons), or null when it asks for the chat. */
export function buttonsTarget(search: string, hash: string): string | null {
  if (hash === "#pool") return `${BUTTONS_PATH}#pool`;
  if (new URLSearchParams(search).get("view") === "buttons") return BUTTONS_PATH;
  return null;
}
