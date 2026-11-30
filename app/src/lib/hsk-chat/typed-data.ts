import type { TypedData } from "./types";

/*
  Tool answers carry EIP-712 documents as JSON: integers that can exceed 2^53
  are decimal strings. viem hashes and signs integers as bigint, so every
  uint/int field is turned into a bigint here, walking the document's own
  types. A field that is not a whole number makes this throw, and the card
  that asked stays off.
*/

type Field = { name: string; type: string };

function convert(value: unknown, type: string, types: TypedData["types"]): unknown {
  if (type.endsWith("[]")) {
    if (!Array.isArray(value)) throw new Error(`typed data: ${type} is not an array`);
    return value.map((v) => convert(v, type.slice(0, -2), types));
  }
  if (/^u?int\d*$/.test(type)) {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === "string" && /^-?\d{1,78}$/.test(value)) return BigInt(value);
    throw new Error(`typed data: ${type} is not a whole number`);
  }
  const struct = types[type];
  if (struct) return convertStruct(value, struct, types);
  return value;
}

function convertStruct(value: unknown, fields: ReadonlyArray<Field>, types: TypedData["types"]): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error("typed data: struct is not an object");
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!(f.name in src)) throw new Error(`typed data: missing ${f.name}`);
    out[f.name] = convert(src[f.name], f.type, types);
  }
  return out;
}

/** The document in the form viem's hashTypedData / signTypedData / verifyTypedData take. */
export function toViemTypedData(t: TypedData) {
  const struct = t.types[t.primaryType];
  if (!struct) throw new Error("typed data: unknown primary type");
  const types = Object.fromEntries(Object.entries(t.types).filter(([k]) => k !== "EIP712Domain"));
  return {
    domain: t.domain,
    types,
    primaryType: t.primaryType,
    message: convertStruct(t.message, struct, t.types),
    // viem's helpers are generic over literal document types; these documents are built at run time.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}
