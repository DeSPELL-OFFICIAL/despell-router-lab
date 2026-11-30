/*
  Signed state tokens: what the server established, carried by the client.

  The tools keep nothing in server memory. Each answer hands back the facts it
  established as tokens, and the next call presents them again:

    c  the commitment and its round (seller_offers, next_seller)
    k  a comparison (verify_best_execution)
    p  a payment (hsp_pay and the payment card's actions)
    v  a verdict (verdict)

  A token is `hsk1.<slot>.<payload>.<mac>`: the payload is base64url of
  raw-deflated JSON with sorted keys (route calldata is mostly zero bytes and
  shrinks several times), and the mac is HMAC-SHA256 under HSK_STATE_SECRET over
  "hsk1.<slot>.<payload>". A valid mac means "this server issued exactly this",
  so a token cannot be forged (a made-up commitment sent for the router's
  signature, a payment with a higher cap) or moved to another slot.

  The commitment (slot c) is also sealed: its payload is encrypted (AES-256-GCM, a key derived from the secret), so
  the visitor's page cannot read the route or the promised output before the fee is paid. Each sealing uses a fresh
  random 96-bit nonce; the slot and the commitment id are authenticated with it (additional data), and the secret that
  signed it opens it. The secret may be rotated: an older one still opens what it sealed.

  The secret moves no money; it only recognizes this server's own state.
  Several secrets may be given, comma separated: the first signs, all verify,
  so the secret can be rotated.
*/

import { createCipheriv, createDecipheriv, createHmac, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const STATE_SLOTS = ["c", "k", "p", "v"] as const;
export type StateSlot = (typeof STATE_SLOTS)[number];

/** Slots as the client sends and receives them: opaque strings. */
export type StateBag = Partial<Record<StateSlot, string>>;

export type StateError = "state_invalid" | "state_expired";
export type StateRead<T> = { readonly ok: true; readonly value: T; readonly digest: string } | { readonly ok: false; readonly error: StateError };

const VERSION = "hsk1";
/** Slots whose payload is encrypted as well as signed. */
const SEALED_SLOTS: ReadonlySet<StateSlot> = new Set<StateSlot>(["c"]);
const SEAL_IV_BYTES = 12;
const SEAL_TAG_BYTES = 16;
/** A token larger than this is refused unread. The commitment, the largest, is kept under MAX_COMMITMENT_TOKEN_CHARS. */
export const MAX_TOKEN_CHARS = 48 * 1024;
/** The most a commitment state token may be (tools.ts leaves out its least useful routes to fit). */
export const MAX_COMMITMENT_TOKEN_CHARS = 40 * 1024;
/** A payload larger than this once inflated is refused (no inflating attacker-sized data; only signed tokens get here). */
const MAX_PAYLOAD_BYTES = 512 * 1024;
export const MIN_SECRET_CHARS = 32;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

export type StateSigner = {
  /**
    Signs `body` for `slot`, adding iat and exp (unix seconds). `bind` names what a sealed payload belongs to (the
    commitment id): it is part of the seal, so the token opens only for it.
  */
  sign(slot: StateSlot, body: Record<string, unknown>, ttlSec: number, bind?: string): string;
  /** Checks the mac, the slot and the expiry. `digest` names the token (sha256 of it), for binding one token to another. */
  read<T>(slot: StateSlot, token: unknown, bind?: string): StateRead<T>;
  /** A value only this server can compute (HMAC), for deterministic ids. */
  derive(label: string): string;
};

export function createStateSigner(secrets: readonly string[], nowSec: () => number = () => Math.floor(Date.now() / 1000)): StateSigner {
  const keys = secrets.map((s) => s.trim()).filter((s) => s.length > 0);
  if (keys.length === 0 || keys.some((k) => k.length < MIN_SECRET_CHARS)) throw new Error(`each state secret must be at least ${MIN_SECRET_CHARS} characters`);
  const mac = (key: string, data: string) => createHmac("sha256", key).update(data).digest();
  const sealKey = (key: string, slot: StateSlot) => Buffer.from(hkdfSync("sha256", key, "", `${VERSION}.seal.${slot}`, 32));
  const aad = (slot: StateSlot, bind: string) => Buffer.from(`${VERSION}.${slot}.${bind}`);

  return {
    sign(slot, body, ttlSec, bind = "") {
      const iat = nowSec();
      const deflated = deflateRawSync(Buffer.from(JSON.stringify(canonical({ ...body, iat, exp: iat + ttlSec }))));
      let payload: string;
      if (SEALED_SLOTS.has(slot)) {
        const iv = randomBytes(SEAL_IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", sealKey(keys[0]!, slot), iv, { authTagLength: SEAL_TAG_BYTES });
        cipher.setAAD(aad(slot, bind));
        const sealed = Buffer.concat([cipher.update(deflated), cipher.final()]);
        payload = Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
      } else {
        payload = deflated.toString("base64url");
      }
      const signed = `${VERSION}.${slot}.${payload}`;
      return `${signed}.${mac(keys[0]!, signed).toString("base64url")}`;
    },
    read<T>(slot: StateSlot, token: unknown, bind = ""): StateRead<T> {
      if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) return { ok: false, error: "state_invalid" };
      const parts = token.split(".");
      if (parts.length !== 4 || parts[0] !== VERSION || parts[1] !== slot) return { ok: false, error: "state_invalid" };
      const [, , payload, tag] = parts as [string, string, string, string];
      if (!/^[A-Za-z0-9_-]+$/u.test(payload) || !/^[A-Za-z0-9_-]{43}$/u.test(tag)) return { ok: false, error: "state_invalid" };
      // Compare the text of the mac, not its decoded bytes: 43 base64url characters carry 2 unused bits, so four
      // spellings decode to the same bytes. Only the spelling this server writes is accepted, so one token has one
      // text (tokens are named by their text: `digest`).
      const signed = `${VERSION}.${slot}.${payload}`;
      const given = Buffer.from(tag, "utf8");
      const matched = keys.find((key) => timingSafeEqual(Buffer.from(mac(key, signed).toString("base64url"), "utf8"), given));
      if (matched === undefined) return { ok: false, error: "state_invalid" };
      // Only a payload this server signed is inflated (the mac is checked first).
      let body: unknown;
      try {
        let deflated = Buffer.from(payload, "base64url");
        if (SEALED_SLOTS.has(slot)) {
          // Opened with the key that made it (the same secret whose mac matched).
          const decipher = createDecipheriv("aes-256-gcm", sealKey(matched, slot), deflated.subarray(0, SEAL_IV_BYTES), { authTagLength: SEAL_TAG_BYTES });
          decipher.setAAD(aad(slot, bind));
          decipher.setAuthTag(deflated.subarray(SEAL_IV_BYTES, SEAL_IV_BYTES + SEAL_TAG_BYTES));
          deflated = Buffer.concat([decipher.update(deflated.subarray(SEAL_IV_BYTES + SEAL_TAG_BYTES)), decipher.final()]);
        }
        body = JSON.parse(inflateRawSync(deflated, { maxOutputLength: MAX_PAYLOAD_BYTES }).toString("utf8"));
      } catch {
        return { ok: false, error: "state_invalid" };
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "state_invalid" };
      const exp = (body as { exp?: unknown }).exp;
      if (typeof exp !== "number" || !Number.isSafeInteger(exp)) return { ok: false, error: "state_invalid" };
      if (nowSec() > exp) return { ok: false, error: "state_expired" };
      return { ok: true, value: body as T, digest: createHash("sha256").update(token).digest("hex") };
    },
    derive(label) {
      return mac(keys[0]!, `${VERSION}.derive.${label}`).toString("hex");
    },
  };
}

/** Reads the `state` argument of a tool call: an object of slot strings, or nothing. Never throws. */
export function stateBagOf(value: unknown): StateBag | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const bag: StateBag = {};
  for (const [key, token] of Object.entries(value as Record<string, unknown>)) {
    if (!(STATE_SLOTS as readonly string[]).includes(key)) return null;
    if (token === undefined || token === null) continue;
    if (typeof token !== "string") return null;
    bag[key as StateSlot] = token;
  }
  return bag;
}
