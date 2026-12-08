/*
  Which parts of the site are open: /hsk, /reactive, /xlayer and /cmc for now; the rest of
  the code stays in the repository and answers 404 (proxy.ts, and the first
  line of each closed page and server action).

  To reopen a part, add its name to OPEN_TRACKS, and move its paths from
  closed to open in the tests (open-tracks, proxy, closed-tracks).
*/

/** Every part of the site and the paths it owns, each with everything below it. "home" is the list at /. */
export const TRACK_PATHS = {
  hsk: ["/hsk", "/api/hsk"],
  home: [],
  reactive: ["/reactive", "/api/reactive"],
  xlayer: ["/xlayer"],
  ethglobal: ["/ethglobal"],
  cmc: ["/cmc"],
  swap: ["/swap"],
  card: ["/card"],
} as const satisfies Record<string, readonly string[]>;

export type Track = keyof typeof TRACK_PATHS;

export const OPEN_TRACKS: readonly Track[] = ["hsk", "reactive", "xlayer", "cmc"];

/** Where / goes while "home" is closed. */
export const START = "/hsk";

export const isOpen = (track: Track, open: readonly Track[] = OPEN_TRACKS): boolean => open.includes(track);

/** The path as the router may come to read it: decoded, one slash between parts, lower case. */
function plain(path: string): string {
  let out = path;
  for (let i = 0; i < 3 && out.includes("%"); i++) {
    try {
      out = decodeURIComponent(out);
    } catch {
      break; // not valid encoding: no page has such a path
    }
  }
  return out.replace(/\/+/gu, "/").toLowerCase();
}

/** Whether a closed track owns this path. "/a" owns "/a", "/a/b" and the build's own forms of it ("/a.rsc"), not "/ab". */
export function closedPath(path: string, open: readonly Track[] = OPEN_TRACKS): boolean {
  const p = plain(path);
  return (Object.keys(TRACK_PATHS) as Track[]).some(
    (track) => !isOpen(track, open) && TRACK_PATHS[track].some((own) => p === own || p.startsWith(`${own}/`) || p.startsWith(`${own}.`)),
  );
}
