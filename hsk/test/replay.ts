/*
  Replays recorded exchanges (scripts/live-check.ts --record) as a fetch.
  A request matches a recording by method, URL, query and body (JSON-RPC ids
  ignored); identical requests are answered in recorded order. An unrecorded
  request throws, so a test cannot silently reach the network.
*/

import { readFileSync } from "node:fs";
import type { Fetch } from "../src/rpc.ts";

type Exchange = { url: string; query: Record<string, string>; method: string; request: unknown; response: unknown };

export type Recording = { scene: string; amount: string; commitment: Record<string, unknown> & { createdAt: number }; exchanges: Exchange[] };

export function loadRecording(name = "recorded-block.json"): Recording {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Recording;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) if (key !== "id") out[key] = canonical((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

function keyOf(method: string, url: string, query: Record<string, string>, body: unknown): string {
  return JSON.stringify([method, url.replace(/\/$/u, ""), canonical(query), canonical(body)]);
}

export function replayFetch(recording: Recording): { fetch: Fetch; unmatched: string[]; calls: () => number } {
  const queues = new Map<string, unknown[]>();
  for (const e of recording.exchanges) {
    const key = keyOf(e.method, e.url, e.query, e.request);
    queues.set(key, [...(queues.get(key) ?? []), e.response]);
  }
  const unmatched: string[] = [];
  let count = 0;
  const fetchImpl: Fetch = async (input, init) => {
    count += 1;
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(raw);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const key = keyOf(init?.method ?? "GET", `${u.origin}${u.pathname}`, Object.fromEntries(u.searchParams), body);
    const queue = queues.get(key);
    if (!queue || queue.length === 0) {
      unmatched.push(`${init?.method ?? "GET"} ${u.origin}${u.pathname} ${JSON.stringify(body)?.slice(0, 120)}`);
      throw new Error("unrecorded request");
    }
    // Keep the last answer for repeats (a second check of the same block reads the same state).
    const response = queue.length > 1 ? queue.shift() : queue[0];
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetchImpl, unmatched, calls: () => count };
}
