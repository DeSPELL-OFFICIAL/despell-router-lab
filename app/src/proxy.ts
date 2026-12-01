import { NextResponse, type NextRequest } from "next/server";
import { closedPath, isOpen, START } from "@/lib/open-tracks";

/*
  Closed parts of the site (lib/open-tracks.ts) answer 404 here, before any
  page or server action runs. The pages and the action refuse on their own
  too, so this is not the only lock.
*/
export function proxy(request: NextRequest): NextResponse {
  const path = request.nextUrl.pathname;
  if (path === "/" && !isOpen("home")) return NextResponse.redirect(new URL(START, request.url), 307);
  if (closedPath(path)) {
    return new NextResponse("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
    });
  }
  return NextResponse.next();
}

// Not on build files, and not on /hsk or its API: those requests pass untouched (a proxy buffers request bodies). The
// matcher is published to browsers, so it lists what to skip and never what is closed.
export const config = { matcher: ["/((?!_next/|hsk$|hsk/|api/hsk$|api/hsk/).*)"] };
