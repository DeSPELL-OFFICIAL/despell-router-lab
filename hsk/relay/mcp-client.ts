/*
  HSP's MCP server, as the relay calls it: Streamable HTTP (MCP 2025-06-18).

    initialize -> notifications/initialized -> tools/list, tools/call

  Answers may be application/json or text/event-stream; the session id the
  server hands out (Mcp-Session-Id) goes back on every later request, and when
  the session is gone (404) the client joins again once. HSP holds its app key
  itself: the relay sends no credential, and HSP admits callers by IP.

  A blocked endpoint is not hammered (HSP guide: "Do not repeatedly retry a
  blocked endpoint"): after a 403 the client sends nothing for 5 minutes, after
  a failed connection or a timeout for 30 seconds, and after five 5xx or 429
  answers in a row for 30 seconds. While paused it fails at once with kind
  "blocked", so a paused call certainly never reached HSP. Redirects are not
  followed. The time limit covers reading the answer body too.
*/

export const HSP_QA_MCP_URL = "https://mcp-qa.hashkeymerchant.com/";
const CLIENT_PROTOCOL_VERSION = "2025-06-18";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const FAILURES_BEFORE_PAUSE = 5;

export type HspTransportErrorKind = "forbidden" | "http" | "network" | "timeout" | "blocked" | "protocol";

export class HspTransportError extends Error {
  readonly kind: HspTransportErrorKind;
  readonly status: number | null;
  /** A piece of the body HSP sent (untrusted text). Kept apart from our own message. */
  readonly detail: string | null;
  constructor(kind: HspTransportErrorKind, message: string, status: number | null = null, detail: string | null = null) {
    super(message);
    this.name = "HspTransportError";
    this.kind = kind;
    this.status = status;
    this.detail = detail;
  }
}

export class HspRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "HspRpcError";
    this.code = code;
  }
}

/**
  A tool call ended with `isError`. `gatewayCode` is the HSP error number in the result (30043: the quote expired).
  `local` means the relay stopped the call before sending it (the tool is not listed, or the arguments do not fit
  its live schema): only then is it certain HSP received nothing.
*/
export class HspToolError extends Error {
  readonly tool: string;
  readonly gatewayCode: string | null;
  /** The code came from a code field of the result, not from a number found in its text. */
  readonly codeInField: boolean;
  readonly payload: unknown;
  readonly local: boolean;
  constructor(tool: string, message: string, gatewayCode: string | null, payload: unknown, local = false, codeInField = false) {
    super(message);
    this.name = "HspToolError";
    this.tool = tool;
    this.gatewayCode = gatewayCode;
    this.codeInField = codeInField;
    this.payload = payload;
    this.local = local;
  }
}

const notSent = new WeakSet<object>();

/** Marks an error as thrown before the call it belongs to left this process (joining failed, paused, listing failed). */
export function markNotSent(error: unknown): void {
  if (typeof error === "object" && error !== null) notSent.add(error);
}

/** True when the call certainly never reached HSP's tool, so HSP did nothing with it. */
export function sentNothing(error: unknown): boolean {
  return typeof error === "object" && error !== null && notSent.has(error);
}

export type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };

export type HspMcp = {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};

export type HspMcpClientOptions = {
  url?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  forbiddenCooldownMs?: number;
  networkCooldownMs?: number;
  clock?: () => number;
};

type JsonRpcResponse = { jsonrpc: "2.0"; id: number | string; result?: unknown; error?: { code: number; message: string } };

function isResponseFor(message: unknown, id: number): message is JsonRpcResponse {
  if (!message || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  return m.id === id && ("result" in m || "error" in m);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** Finds the answer to request `id` in an SSE body, and stops reading once found. */
async function readSseResponse(body: ReadableStream<Uint8Array>, id: number): Promise<JsonRpcResponse | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) throw new HspTransportError("protocol", "HSP response is too large");
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) buffer += "\n\n";
      buffer = buffer.replaceAll("\r\n", "\n");
      let cut = buffer.indexOf("\n\n");
      while (cut >= 0) {
        const event = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /u, ""))
          .join("\n");
        if (data.length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = null;
          }
          for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
            if (isResponseFor(message, id)) return message;
          }
        }
        cut = buffer.indexOf("\n\n");
      }
      if (done) return null;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Reads a body of at most 2 MB, stopping as soon as it is larger (declared or counted). */
async function readLimitedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    response.body?.cancel().catch(() => {});
    throw new HspTransportError("protocol", "HSP response is too large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new HspTransportError("protocol", "HSP response is too large");
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** A tool result's body: `structuredContent` when present, else the first text item read as JSON, else that text. */
export function toolPayload(result: unknown): { payload: unknown; text: string } {
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const content = Array.isArray(r.content) ? r.content : [];
  const texts = content
    .filter(
      (item): item is { type: "text"; text: string } =>
        !!item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string",
    )
    .map((item) => item.text);
  const text = texts.join("\n");
  if (r.structuredContent !== undefined && r.structuredContent !== null) return { payload: r.structuredContent, text };
  if (texts.length > 0) {
    try {
      return { payload: JSON.parse(texts[0]!), text };
    } catch {
      return { payload: texts[0], text };
    }
  }
  return { payload: null, text };
}

/** The HSP error number in a nonzero `code`/`error_code` field of a result (or of its `error`), or null. */
export function gatewayCodeField(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  for (const key of ["code", "error_code", "errorCode"]) {
    const value = p[key];
    if ((typeof value === "number" && value !== 0) || (typeof value === "string" && /^[1-9][0-9]{3,5}$/u.test(value))) return String(value);
  }
  return p.error && typeof p.error === "object" ? gatewayCodeField(p.error) : null;
}

/** The HSP error number in a result: a code field first, else a five-digit number in the text. */
export function findGatewayCode(payload: unknown, text: string): string | null {
  const field = gatewayCodeField(payload);
  if (field) return field;
  const match = /\b([1-9][0-9]{4})\b/u.exec(text);
  return match ? match[1]! : null;
}

export type HspMcpClient = HspMcp & { state(): { initialized: boolean; protocolVersion: string | null; blockedUntil: number } };

export function createHspMcpClient(options: HspMcpClientOptions = {}): HspMcpClient {
  const url = options.url ?? HSP_QA_MCP_URL;
  const doFetch = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 20_000;
  const forbiddenCooldownMs = options.forbiddenCooldownMs ?? 5 * 60_000;
  const networkCooldownMs = options.networkCooldownMs ?? 30_000;
  const clock = options.clock ?? Date.now;

  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let initialized = false;
  let initializing: Promise<void> | null = null;
  let nextId = 1;
  let blockedUntil = 0;
  let failuresInARow = 0;

  function headers(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "despell-hsk-relay/1",
    };
    if (sessionId) h["mcp-session-id"] = sessionId;
    if (protocolVersion) h["mcp-protocol-version"] = protocolVersion;
    return h;
  }

  function pause(ms: number): void {
    blockedUntil = Math.max(blockedUntil, clock() + ms);
  }

  async function send(message: Record<string, unknown>): Promise<Response> {
    const now = clock();
    if (now < blockedUntil) {
      const paused = new HspTransportError("blocked", `HSP calls are paused for ${Math.ceil((blockedUntil - now) / 1000)} s after refused or failed calls`);
      markNotSent(paused);
      throw paused;
    }
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(message),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      pause(networkCooldownMs);
      const timedOut = isTimeout(error);
      throw new HspTransportError(timedOut ? "timeout" : "network", timedOut ? "HSP did not answer in time" : "could not reach HSP");
    }
    if (response.status === 403) {
      pause(forbiddenCooldownMs);
      response.body?.cancel().catch(() => {});
      throw new HspTransportError("forbidden", "HSP refused the connection (403); the relay's IP may not be allowed yet", 403);
    }
    if (response.status === 429 || response.status >= 500) {
      failuresInARow += 1;
      if (failuresInARow >= FAILURES_BEFORE_PAUSE) {
        failuresInARow = 0;
        pause(networkCooldownMs);
      }
    } else if (response.ok) {
      failuresInARow = 0;
    }
    return response;
  }

  async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = nextId++;
    const response = await send({ jsonrpc: "2.0", id, method, params });
    if (!response.ok) {
      const body = (await readLimitedText(response).catch(() => "")).slice(0, 300);
      throw new HspTransportError("http", `HSP answered HTTP ${response.status}`, response.status, body || null);
    }
    const returnedSession = response.headers.get("mcp-session-id");
    if (method === "initialize" && returnedSession) sessionId = returnedSession;
    const type = response.headers.get("content-type") ?? "";
    let message: JsonRpcResponse | null = null;
    try {
      if (type.includes("text/event-stream") && response.body) {
        message = await readSseResponse(response.body, id);
      } else {
        const text = await readLimitedText(response);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new HspTransportError("protocol", "HSP answered with something that is not JSON");
        }
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          if (isResponseFor(item, id)) message = item;
        }
      }
    } catch (error) {
      if (error instanceof HspTransportError) throw error;
      // The headers came, then the body timed out or the connection dropped: the same as a failed connection.
      pause(networkCooldownMs);
      const timedOut = isTimeout(error);
      throw new HspTransportError(timedOut ? "timeout" : "network", timedOut ? "HSP did not finish its answer in time" : "the HSP connection broke during the answer");
    }
    if (!message) throw new HspTransportError("protocol", `HSP gave no answer for ${method}`);
    if (message.error) throw new HspRpcError(message.error.code, message.error.message);
    return message.result;
  }

  async function notify(method: string): Promise<void> {
    const response = await send({ jsonrpc: "2.0", method });
    response.body?.cancel().catch(() => {});
    if (!response.ok) throw new HspTransportError("http", `HSP answered HTTP ${response.status} to ${method}`, response.status);
  }

  async function initialize(): Promise<void> {
    sessionId = null;
    protocolVersion = null;
    const result = (await rpc("initialize", {
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "despell-hsk-relay", version: "1.0.0" },
    })) as { protocolVersion?: unknown } | undefined;
    protocolVersion = typeof result?.protocolVersion === "string" ? result.protocolVersion : CLIENT_PROTOCOL_VERSION;
    await notify("notifications/initialized");
    initialized = true;
  }

  async function ensureInitialized(): Promise<void> {
    if (initialized) return;
    if (!initializing) {
      initializing = initialize().finally(() => {
        initializing = null;
      });
    }
    await initializing;
  }

  /** Joins if needed. A failure here comes before the request left, and is marked so. */
  async function joined(): Promise<void> {
    try {
      await ensureInitialized();
    } catch (error) {
      markNotSent(error);
      throw error;
    }
  }

  async function request(method: string, params: Record<string, unknown>): Promise<unknown> {
    await joined();
    try {
      return await rpc(method, params);
    } catch (error) {
      // The session ended: the spec answers 404 to a stale session id and runs nothing. Join again once.
      if (error instanceof HspTransportError && error.status === 404 && sessionId) {
        initialized = false;
        await joined();
        return rpc(method, params);
      }
      throw error;
    }
  }

  return {
    async listTools() {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const result = (await request("tools/list", cursor ? { cursor } : {})) as { tools?: unknown; nextCursor?: unknown };
        if (Array.isArray(result?.tools)) {
          for (const tool of result.tools) {
            if (tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string") tools.push(tool as McpTool);
          }
        }
        cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
        if (!cursor) break;
      }
      return tools;
    },
    async callTool(name, args) {
      const result = await request("tools/call", { name, arguments: args });
      const { payload, text } = toolPayload(result);
      if ((result as { isError?: unknown } | undefined)?.isError === true) {
        const field = gatewayCodeField(payload);
        throw new HspToolError(name, text.slice(0, 500) || `${name} failed`, field ?? findGatewayCode(null, text), payload, false, field !== null);
      }
      return payload;
    },
    async close() {
      if (!sessionId) return;
      try {
        await doFetch(url, { method: "DELETE", headers: headers(), redirect: "manual", signal: AbortSignal.timeout(5_000) });
      } catch {
        // Closing is best effort.
      }
      sessionId = null;
      initialized = false;
    },
    state() {
      return { initialized, protocolVersion, blockedUntil };
    },
  };
}
