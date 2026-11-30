/*
  The relay's HTTP handler. In order: the shared secret in
  `Authorization: Bearer` (missing or wrong: 401, the service is not called),
  the route, its per-minute limit (429; status reads have their own, larger
  one), the body (64 KB cap), the service.
  The routes are listed in README.md ("HTTP API").
*/

import type { IncomingMessage, ServerResponse } from "node:http";
import { isFlowId } from "../src/hsp.ts";
import { bearerTokenOf, createMinuteLimiter, relayKeyMatches, type MinuteLimiter } from "./auth.ts";
import { safeErrorText } from "./safe-error.ts";
import type { RelayService, ServiceResult } from "./service.ts";

export const MAX_BODY_BYTES = 64 * 1024;

type RouteName = "health" | "tools" | "chainConfig" | "router" | "createOrder" | "prepare" | "finalize" | "submit" | "getFlow" | "registration" | "register";

const FLOW = "([^/]{1,128})";
const ROUTES: { method: string; pattern: RegExp; name: RouteName }[] = [
  { method: "GET", pattern: /^\/v1\/health$/u, name: "health" },
  { method: "GET", pattern: /^\/v1\/tools$/u, name: "tools" },
  { method: "GET", pattern: /^\/v1\/chain-config$/u, name: "chainConfig" },
  { method: "GET", pattern: /^\/v1\/router$/u, name: "router" },
  { method: "POST", pattern: /^\/v1\/orders$/u, name: "createOrder" },
  { method: "POST", pattern: new RegExp(`^/v1/orders/${FLOW}/prepare$`, "u"), name: "prepare" },
  { method: "POST", pattern: new RegExp(`^/v1/orders/${FLOW}/finalize$`, "u"), name: "finalize" },
  { method: "POST", pattern: new RegExp(`^/v1/orders/${FLOW}/submit$`, "u"), name: "submit" },
  { method: "GET", pattern: new RegExp(`^/v1/orders/${FLOW}$`, "u"), name: "getFlow" },
  { method: "GET", pattern: new RegExp(`^/v1/orders/${FLOW}/registration$`, "u"), name: "registration" },
  { method: "POST", pattern: new RegExp(`^/v1/orders/${FLOW}/register$`, "u"), name: "register" },
];

function send(res: ServerResponse, result: ServiceResult, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(result.body);
  res.writeHead(result.status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text).toString(),
    ...headers,
  });
  res.end(text);
}

type BodyRead = { ok: true; body: unknown } | { ok: false; status: number; error: string };

/**
  Reads a JSON body of at most 64 KB. Past the cap (declared or counted, chunked bodies too) it stops reading and the
  answer is 413 with `Connection: close`, so the rest of the upload is never taken in.
*/
function readJson(req: IncomingMessage): Promise<BodyRead> {
  const tooLarge: BodyRead = { ok: false, status: 413, error: "body_too_large" };
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    req.pause();
    return Promise.resolve(tooLarge);
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (result: BodyRead) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > MAX_BODY_BYTES) {
        req.pause();
        finish(tooLarge);
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (total === 0) return finish({ ok: true, body: {} });
      try {
        finish({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        finish({ ok: false, status: 400, error: "bad_json" });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "bad_body" }));
  });
}

/** Routes that only read the ledger (a status refresh asks HSP at most once per 15 seconds per flow). */
const READ_ROUTES: ReadonlySet<RouteName> = new Set<RouteName>(["health", "router", "getFlow", "registration"]);

export function createRelayHandler(input: {
  service: RelayService;
  secret: string;
  /** Calls that reach HSP or the chain. */
  limiter: MinuteLimiter;
  /** Status reads, and unknown paths. */
  readLimiter: MinuteLimiter;
  health: () => Record<string, unknown>;
  log?: (event: Record<string, unknown>) => void;
}) {
  const log = input.log ?? (() => {});
  // At most 30 unauthorized lines a minute, so knocking from outside does not flood the log. The 401 is always sent.
  const unauthorizedLog = createMinuteLimiter(30);
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://relay.local");
    } catch {
      url = new URL("http://relay.local/");
    }
    const path = url.pathname;
    if (!relayKeyMatches(bearerTokenOf(req.headers.authorization), input.secret)) {
      req.resume();
      if (unauthorizedLog.take().ok) log({ event: "relay_unauthorized", method, path: path.slice(0, 80) });
      send(res, { status: 401, body: { ok: false, error: "unauthorized", message: "missing or wrong Authorization bearer token" } });
      return;
    }
    let matched: { name: RouteName; flowId: string } | null = null;
    let methodMismatch = false;
    for (const route of ROUTES) {
      const m = route.pattern.exec(path);
      if (!m) continue;
      if (route.method !== method) {
        methodMismatch = true;
        continue;
      }
      // The app sends the flow id through encodeURIComponent (a ":" arrives as %3A).
      let flowId = "";
      try {
        flowId = m[1] === undefined ? "" : decodeURIComponent(m[1]);
      } catch {
        flowId = "\u0000";
      }
      matched = { name: route.name, flowId };
      break;
    }
    const allowed = (matched && !READ_ROUTES.has(matched.name) ? input.limiter : input.readLimiter).take();
    if (!allowed.ok) {
      req.resume();
      log({ event: "relay_rate_limited", method, path: path.slice(0, 80) });
      send(res, { status: 429, body: { ok: false, error: "rate_limited", message: "too many requests this minute" } }, { "retry-after": String(allowed.retryAfterSec) });
      return;
    }
    if (!matched || (matched.flowId !== "" && !isFlowId(matched.flowId))) {
      req.resume();
      send(res, methodMismatch && !matched ? { status: 405, body: { ok: false, error: "method_not_allowed" } } : { status: 404, body: { ok: false, error: "not_found" } });
      return;
    }
    let body: unknown = {};
    if (method === "POST") {
      const read = await readJson(req);
      if (!read.ok) {
        send(res, { status: read.status, body: { ok: false, error: read.error } }, read.status === 413 ? { connection: "close" } : {});
        return;
      }
      body = read.body;
    } else {
      req.resume();
    }
    const flowId = matched.flowId;
    const s = input.service;
    try {
      let result: ServiceResult;
      switch (matched.name) {
        case "health":
          result = { status: 200, body: { ok: true, ...input.health() } };
          break;
        case "tools":
          result = await s.listTools();
          break;
        case "chainConfig":
          result = await s.chainConfig();
          break;
        case "router":
          result = s.router();
          break;
        case "createOrder":
          result = await s.createOrder(body);
          break;
        case "prepare":
          result = await s.preparePayment(flowId, body);
          break;
        case "finalize":
          result = await s.finalizePayment(flowId, body);
          break;
        case "submit":
          result = await s.submitPayment(flowId, body);
          break;
        case "getFlow":
          result = await s.getFlow(flowId, { refresh: url.searchParams.get("refresh") === "1" });
          break;
        case "registration":
          result = s.registration(flowId);
          break;
        case "register":
          result = await s.registerNow(flowId);
          break;
      }
      send(res, result);
    } catch (error) {
      log({ event: "relay_error", route: matched.name, message: safeErrorText(error) });
      send(res, { status: 500, body: { ok: false, error: "internal" } });
    }
  };
}
