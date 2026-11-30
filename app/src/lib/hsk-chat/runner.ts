import { takeMeasuringCall } from "@/lib/hsk/measuring-limit";
import { runHskTool } from "@/lib/hsk/tools";
import { runStubTool } from "./stub-tools";
import type { RunTool, ToolAnswer } from "./types";

/*
  Where the chat's tools run.

  - By default, and always on Vercel production: in this server process,
    through the same runner as /api/hsk/tools (runHskTool, hsk/README.md
    "Tool API").
  - Off production only:
    - HSK_TOOLS_URL set: the Tool API over HTTP (POST <url>/api/hsk/tools/<tool>),
      for example another local checkout. https, or localhost.
    - Otherwise, with the scripted model (HSK_CHAT_STUB_MODEL=1): stand-in
      tools of the same shape that mark every card as a stub and keep every
      transaction button off.

  The chat (model tools) and the cards' actions use the same runner, so they
  see the same commitments and payment flows.
*/

type Env = Readonly<Record<string, string | undefined>>;

export type ToolsMode = { kind: "in-process" } | { kind: "http"; base: string } | { kind: "stub" };

export function toolsMode(env: Env = process.env): ToolsMode {
  if (env.VERCEL_ENV === "production") return { kind: "in-process" };
  const raw = env.HSK_TOOLS_URL?.trim();
  if (raw) {
    try {
      const u = new URL(raw);
      const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      if (u.protocol === "https:" || (u.protocol === "http:" && local)) return { kind: "http", base: u.origin };
    } catch {
      // not a URL: fall through
    }
  }
  if (env.HSK_CHAT_STUB_MODEL === "1") return { kind: "stub" };
  return { kind: "in-process" };
}

const TOOL_NAME = /^[a-z_]{3,40}$/;

export function httpRunner(base: string, fetchImpl: typeof fetch = fetch): RunTool {
  return async (name, args): Promise<ToolAnswer> => {
    if (!TOOL_NAME.test(name)) return { ok: false, error: "unknown_tool", message: "Unknown tool." };
    try {
      const res = await fetchImpl(`${base}/api/hsk/tools/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(55_000),
        cache: "no-store",
      });
      const json = (await res.json().catch(() => null)) as ToolAnswer | null;
      if (json && typeof json === "object" && "ok" in json) return json;
      return { ok: false, error: "tools_unavailable", message: "The tools did not answer." };
    } catch {
      return { ok: false, error: "tools_unavailable", message: "The tools did not answer." };
    }
  };
}

export const runTool: RunTool = async (name, args) => {
  // Quote-and-simulate tools share one per-process counter with /api/hsk/tools (lib/hsk/measuring-limit.ts).
  if (!takeMeasuringCall(name)) return { ok: false, error: "rate_limited", message: "Too many checks right now. Try again in a minute." };
  const mode = toolsMode();
  if (mode.kind === "http") return httpRunner(mode.base)(name, args);
  if (mode.kind === "stub") return runStubTool(name, args);
  return runHskTool(name, args) as Promise<ToolAnswer>;
};

export function toolsAreStubs(): boolean {
  return toolsMode().kind === "stub";
}
