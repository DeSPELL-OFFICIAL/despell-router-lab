import { callerAddress, createChatGate } from "./guard";
import { runTool } from "./runner";
import { CARD_ACTIONS } from "./types";

/*
  The cards' own steps: the payment card's hsp_prepare, hsp_finalize,
  hsp_submit and hsp_status, the swap card's swap_card refresh (a quote
  older than 30 seconds is built and simulated again before sending), and the
  settlement card's own settle_and_record: with the mined settlement, to get
  its record, or without one, the chat's first call again, where the network
  could not be read. The cards call them, never the model.

  They are served by the chat's own route (POST /api/hsk/chat?card=1) and
  carry the commitment's signed state (args.state, state.ts): the tools keep
  nothing between calls, so any instance can answer. Only these six names pass.
*/

const take = createChatGate();
const LIMITS = { perAddressPerMinute: 60, globalPerMinute: 600 };
// swap_card also counts against the shared measuring counter inside runTool; this keeps one address from using it all.
const takeMeasuring = createChatGate();
const MEASURING = { perAddressPerMinute: 6, globalPerMinute: 30 };
// A step carries the commitment's signed state (hsk/README.md, "State": at most about 50 KB per commitment).
const MAX_BODY_BYTES = 128 * 1024;

/** The card's two settle_and_record calls and no other shape; the tools check the signature and the state in both. */
const SETTLE_ARGS = new Set(["commitmentId", "verdictSig", "state", "settlementTx"]);
function isSettleCall(args: Record<string, unknown>): boolean {
  return (
    Object.keys(args).every((k) => SETTLE_ARGS.has(k)) &&
    typeof args.commitmentId === "string" &&
    typeof args.verdictSig === "string" &&
    /^0x(?:[0-9a-f]{2}){65,4096}$/i.test(args.verdictSig) &&
    (!("settlementTx" in args) || (typeof args.settlementTx === "string" && /^0x[0-9a-f]{64}$/i.test(args.settlementTx)))
  );
}

const refuse = (status: number, error: string, message: string) => Response.json({ ok: false, error, message }, { status });

export async function handleCardAction(req: Request): Promise<Response> {
  if (!take(callerAddress(req.headers), LIMITS)) return refuse(429, "rate_limited", "Too many requests just now.");
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return refuse(413, "too_large", "The request body is too large.");
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return refuse(413, "too_large", "The request body is too large.");
  let body: { action?: unknown; args?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return refuse(400, "bad_request", "Malformed request.");
  }
  const action = typeof body?.action === "string" && [...CARD_ACTIONS, "swap_card", "settle_and_record"].includes(body.action) ? body.action : null;
  const args = body?.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : null;
  if (!action || !args) return refuse(400, "bad_request", "Unknown payment step.");
  if (action === "settle_and_record" && !isSettleCall(args)) return refuse(400, "bad_request", "Unknown payment step.");
  if (action === "swap_card" && !takeMeasuring(callerAddress(req.headers), MEASURING)) return refuse(429, "rate_limited", "Too many requests just now.");
  return Response.json(await runTool(action, args));
}
