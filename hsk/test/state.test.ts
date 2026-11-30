import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createStateSigner, stateBagOf } from "../src/state.ts";

const A = "secret-a-0123456789abcdef0123456789";
const B = "secret-b-0123456789abcdef0123456789";

test("a token reads back only in its own slot, unaltered, before it expires", () => {
  let now = 1_000;
  const signer = createStateSigner([A], () => now);
  const token = signer.sign("p", { cid: "c_1", amount: "100000" }, 60);
  const read = signer.read<{ cid: string; amount: string; iat: number; exp: number }>("p", token);
  assert.ok(read.ok);
  assert.equal(read.value.amount, "100000");
  assert.equal(read.value.exp, 1_060);
  assert.match(read.digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual(signer.read("c", token), { ok: false, error: "state_invalid" }, "another slot");
  const [v, slot, payload, mac] = token.split(".");
  const body = JSON.parse(inflateRawSync(Buffer.from(payload!, "base64url")).toString());
  const raised = deflateRawSync(Buffer.from(JSON.stringify({ ...body, amount: "100000000" }))).toString("base64url");
  assert.deepEqual(signer.read("p", [v, slot, raised, mac].join(".")), { ok: false, error: "state_invalid" }, "altered payload");
  assert.deepEqual(signer.read("p", [v, "c", payload, mac].join(".")), { ok: false, error: "state_invalid" }, "slot renamed");
  now = 1_061;
  assert.deepEqual(signer.read("p", token), { ok: false, error: "state_expired" });
});

test("another secret does not verify; a rotated secret list keeps old tokens readable", () => {
  const old = createStateSigner([A], () => 0);
  const token = old.sign("c", { cid: "c_1" }, 60);
  assert.equal(createStateSigner([B], () => 0).read("c", token).ok, false);
  assert.equal(createStateSigner([B, A], () => 0).read("c", token).ok, true);
  assert.throws(() => createStateSigner(["short"]));
  assert.throws(() => createStateSigner([]));
});

test("derived ids depend on the secret", () => {
  assert.equal(createStateSigner([A]).derive("flow:x"), createStateSigner([A]).derive("flow:x"));
  assert.notEqual(createStateSigner([A]).derive("flow:x"), createStateSigner([B]).derive("flow:x"));
});

test("the state argument is an object of slot strings", () => {
  assert.deepEqual(stateBagOf(undefined), {});
  assert.deepEqual(stateBagOf({ c: "x", p: null }), { c: "x" });
  assert.equal(stateBagOf({ q: "x" }), null);
  assert.equal(stateBagOf({ c: 1 }), null);
  assert.equal(stateBagOf("c"), null);
});

test("a token whose mac is spelled another way is refused", () => {
  // Review note 2 (cac5d4e): 32 bytes take 43 base64url characters, whose last carries 2 unused bits, so up to
  // four spellings decode to the same mac. Only the one the server wrote is accepted (tokens are named by their text).
  const signer = createStateSigner([A], () => 0);
  const token = signer.sign("k", { cid: "c_1" }, 60);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = token.at(-1)!;
  const variants = [1, 2, 3].map((flip) => token.slice(0, -1) + alphabet[alphabet.indexOf(last) ^ flip]);
  assert.equal(signer.read("k", token).ok, true);
  for (const variant of variants) assert.deepEqual(signer.read("k", variant), { ok: false, error: "state_invalid" }, variant.slice(-3));
});
