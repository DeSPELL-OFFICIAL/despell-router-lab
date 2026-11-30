import { runStubTool } from "./stub-tools";
import type { RunTool, ToolAnswer } from "./types";

/*
  Where the chat's tools run.

  - HSK_TOOLS_URL set: the tool API over HTTP (hsk/README.md "Tool API",
    POST <url>/api/hsk/tools/<tool>), for example the tools of another local
    checkout while the two are built side by side. https only, except
    localhost.
  - Otherwise, until the real tool runner (runHskTool, DES-656) is in this
    app, stand-in tools answer in the same shape and mark every card as a stub.

  The chat (model tools) and the payment card's actions use the same runner,
  so they see the same commitments and payment flows.
*/

type Env = Readonly<Record<string, string | undefined>>;

export type ToolsMode = { kind: "http"; base: string } | { kind: "stub" };

export function toolsMode(env: Env = process.env): ToolsMode {
  const raw = env.HSK_TOOLS_URL?.trim();
  if (!raw) return { kind: "stub" };
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol === "https:" || (u.protocol === "http:" && local)) return { kind: "http", base: u.origin };
  } catch {
    // fall through to stubs
  }
  return { kind: "stub" };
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

export const runTool: RunTool = (name, args) => {
  const mode = toolsMode();
  return mode.kind === "http" ? httpRunner(mode.base)(name, args) : runStubTool(name, args);
};

export function toolsAreStubs(): boolean {
  return toolsMode().kind === "stub";
}
