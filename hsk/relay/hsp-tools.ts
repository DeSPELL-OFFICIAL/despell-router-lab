/*
  HSP's eight MCP tools and how the relay calls them.

  Source: the HSP Seoul guide (sections 3, 5-8) and HashKey's Cart Mandate
  documentation. The guide says to call each tool with the names and types of
  its live input schema and not to invent arguments, so every call is first
  fitted to the tool's live `inputSchema` (`fitArgsToSchema`). A name we send
  that the schema lacks, or a field the schema requires that we cannot fill,
  stops the call (fail closed). The payer field of `prepare_payment`, which the
  guide does not name, is renamed to the candidate the schema lists (`payer` on
  HSP QA, read 2026-12-01).
*/

import { createHash, randomBytes } from "node:crypto";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { McpTool } from "./mcp-client.ts";

export const HSP_TOOL_NAMES = [
  "get_chain_config",
  "create_order",
  "get_order",
  "prepare_payment",
  "finalize_payment",
  "estimate_fee",
  "submit_payment",
  "query_payment",
] as const;

export type HspToolName = (typeof HSP_TOOL_NAMES)[number];

export function missingHspTools(tools: readonly McpTool[]): HspToolName[] {
  const names = new Set(tools.map((tool) => tool.name));
  return HSP_TOOL_NAMES.filter((name) => !names.has(name));
}

/** HSP's error number for an expired quote (guide section 7): prepare again and sign the new data. */
export const HSP_QUOTE_EXPIRED_CODE = "30043";

/** Our name -> other names the live schema may use. Only for fields the guide does not name. */
const ARG_ALIASES: Record<string, Record<string, readonly string[]>> = {
  prepare_payment: { payer_address: ["payer_address", "payer", "from_address", "from", "payer_wallet"] },
};

type JsonSchema = { properties?: Record<string, { type?: unknown }>; required?: unknown };

function schemaType(property: { type?: unknown } | undefined): string | null {
  if (!property) return null;
  if (typeof property.type === "string") return property.type;
  if (Array.isArray(property.type)) {
    const types = property.type.filter((t) => t !== "null");
    return types.length === 1 && typeof types[0] === "string" ? types[0] : null;
  }
  return null;
}

function coerce(value: unknown, type: string | null): unknown {
  if (type === "string" && value !== null && typeof value === "object") return JSON.stringify(value);
  if (type === "object" && typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return value;
    }
  }
  if ((type === "integer" || type === "number") && typeof value === "string" && /^-?[0-9]+(\.[0-9]+)?$/u.test(value)) return Number(value);
  return value;
}

export type FitResult = { ok: true; args: Record<string, unknown> } | { ok: false; problems: string[] };

/**
  Fits our arguments to the tool's live schema. A schema that lists no fields takes them as they are. Where the
  schema wants a string and we hold an object, it gets JSON text; where it wants an object and we hold text, it gets
  the parsed object (guide section 7: "the types required by the live schema"). Any other difference is returned as a
  problem, not repaired.
*/
export function fitArgsToSchema(tool: McpTool, args: Record<string, unknown>): FitResult {
  const schema = (tool.inputSchema ?? {}) as JsonSchema;
  const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [];
  if (!properties || Object.keys(properties).length === 0) {
    return required.length === 0 ? { ok: true, args } : { ok: false, problems: [`schema requires ${required.join(", ")} but lists no properties`] };
  }
  const problems: string[] = [];
  const fitted: Record<string, unknown> = {};
  const aliases = ARG_ALIASES[tool.name] ?? {};
  for (const [ourName, value] of Object.entries(args)) {
    if (value === undefined) continue;
    let name = ourName;
    const candidates = aliases[ourName];
    if (!(name in properties) && candidates) {
      const found = candidates.find((candidate) => candidate in properties);
      if (found) name = found;
    }
    if (!(name in properties)) {
      problems.push(`${tool.name}: live schema has no "${ourName}"`);
      continue;
    }
    fitted[name] = coerce(value, schemaType(properties[name]));
  }
  for (const name of required) {
    if (!(name in fitted)) problems.push(`${tool.name}: live schema requires "${name}"`);
  }
  return problems.length === 0 ? { ok: true, args: fitted } : { ok: false, problems };
}

// ---------------------------------------------------------------- get_chain_config

export type PaymentProtocol = "eip3009" | "permit2";

export type ChainConfigEntry = {
  network: string;
  chainId: number;
  tokenAddress: Address;
  decimals: number;
  protocol: PaymentProtocol;
  coin: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function firstArray(record: Record<string, unknown>, keys: readonly string[]): unknown[] | null {
  for (const key of keys) if (Array.isArray(record[key])) return record[key] as unknown[];
  return null;
}

function intOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^[0-9]{1,15}$/u.test(value)) return Number(value);
  return null;
}

type NetworkRow = { name: string | null; chainId: number | null };

/** One token of one network, or null when anything a payment needs is missing or unreadable. */
function readTokenRow(network: NetworkRow, item: unknown): ChainConfigEntry | null {
  const token = asRecord(item);
  if (!token || !network.name || network.chainId === null) return null;
  const address = token.address ?? token.contract_address;
  const decimals = intOf(token.decimals);
  const protocol = token.payment_protocol ?? token.protocol;
  const coin = token.coin ?? token.symbol;
  if (typeof address !== "string" || !isAddress(address, { strict: false })) return null;
  if (decimals === null || decimals > 36) return null;
  if (protocol !== "eip3009" && protocol !== "permit2") return null;
  if (typeof coin !== "string") return null;
  return { network: network.name, chainId: network.chainId, tokenAddress: getAddress(address), decimals, protocol, coin };
}

/**
  Flattens `get_chain_config` into (network, token) rows. Two shapes are read: HSP QA's (read 2026-12-01), where
  `networks[]` and `tokens[]` lie side by side and each token names its `chain_id`, and the guide's (section 5), where
  each network holds its own `tokens[]`. A row missing the network's name, the chain id, or the token's address,
  decimals, protocol (eip3009 or permit2) or symbol is dropped and counted in `skipped`. So is a side-by-side token
  whose `chain_id` no network lists, or more than one does: which network it means is not guessed.
*/
export function readChainConfig(raw: unknown): { entries: ChainConfigEntry[]; skipped: number } {
  const root = asRecord(raw) ?? {};
  const data = asRecord(root.data) ?? root;
  const listed = firstArray(data, ["networks", "chains", "supported_networks", "configs"]);
  const networks = listed ?? (Array.isArray(raw) ? raw : [data]);
  const entries: ChainConfigEntry[] = [];
  let skipped = 0;
  const add = (network: NetworkRow | null | undefined, item: unknown) => {
    const entry = network ? readTokenRow(network, item) : null;
    if (entry) entries.push(entry);
    else skipped += 1;
  };
  /** Null: more than one network lists this chain id. */
  const byChainId = new Map<number, NetworkRow | null>();
  for (const item of networks) {
    const network = asRecord(item);
    if (!network) {
      skipped += 1;
      continue;
    }
    const name = typeof network.network === "string" ? network.network : typeof network.name === "string" ? network.name : null;
    const row: NetworkRow = { name, chainId: intOf(network.chain_id ?? network.chainId) };
    if (row.chainId !== null) byChainId.set(row.chainId, byChainId.has(row.chainId) ? null : row);
    for (const token of firstArray(network, ["tokens", "coins", "assets"]) ?? []) add(row, token);
  }
  if (listed) {
    for (const token of firstArray(data, ["tokens"]) ?? []) {
      const chainId = intOf(asRecord(token)?.chain_id);
      add(chainId === null ? null : byChainId.get(chainId), token);
    }
  }
  return { entries, skipped };
}

/**
  Picks the one row for the escrow's token on the settlement chain. The network and token are never chosen from
  memory (guide section 5): the escrow's `TOKEN()` and the RPC's chain id decide. No match, or more than one, picks
  nothing.
*/
export function selectChainEntry(
  entries: readonly ChainConfigEntry[],
  want: { chainId: number; tokenAddress: Address },
): { ok: true; entry: ChainConfigEntry } | { ok: false; error: string } {
  const matches = entries.filter((entry) => entry.chainId === want.chainId && entry.tokenAddress.toLowerCase() === want.tokenAddress.toLowerCase());
  if (matches.length === 1) return { ok: true, entry: matches[0]! };
  if (matches.length === 0) return { ok: false, error: "the escrow token on the settlement chain is not in get_chain_config" };
  return { ok: false, error: "get_chain_config lists the escrow token more than once; a person must pick one" };
}

// ---------------------------------------------------------------- the create_order cart

export const X402_METHOD = "https://www.x402.org/";

/** Order value cap (USD). One route fee never comes near it. */
export const ORDER_USD_MAX = 100;

export function parseUsdPrice(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !/^[0-9]{1,3}(\.[0-9]{1,2})?$/u.test(raw)) {
    return { ok: false, error: 'priceUsd must be a decimal string with at most two decimals, like "0.10"' };
  }
  const value = Number(raw);
  if (!(value > 0)) return { ok: false, error: "priceUsd must be greater than zero" };
  if (value > ORDER_USD_MAX) return { ok: false, error: `priceUsd must be at most ${ORDER_USD_MAX}` };
  return { ok: true, value: value.toFixed(2) };
}

export function newCartIds(promiseHash: Hex): { cartId: string; paymentRequestId: string } {
  const tag = randomBytes(6).toString("hex");
  return { cartId: `despell-${promiseHash.slice(2, 18)}-${tag}`, paymentRequestId: `despell-pr-${promiseHash.slice(2, 18)}-${tag}` };
}

/** The cart line's label. It carries the whole promise digest, so the HSP order names the promise it pays for. */
export function promiseItemLabel(promiseHash: Hex): string {
  return `DeSpell best-execution route promise ${promiseHash}`;
}

/**
  The `cart_mandate` for `create_order`. No `merchant_authorization` (HSP signs for the merchant, guide section 6).
  Amounts are USD, `x402Version` is 2, and the network and token come from the `get_chain_config` row. HSP overwrites
  each `data.pay_to` with the `pay_to` it is given separately; the same value is put there anyway.
*/
export function buildCartMandate(input: {
  cartId: string;
  paymentRequestId: string;
  merchantName: string;
  payTo: Address;
  entry: ChainConfigEntry;
  priceUsd: string;
  promiseHash: Hex;
  cartExpiry: Date;
}): Record<string, unknown> {
  const amount = { currency: "USD", value: input.priceUsd };
  return {
    contents: {
      id: input.cartId,
      user_cart_confirmation_required: true,
      payment_request: {
        method_data: [
          {
            supported_methods: X402_METHOD,
            data: {
              x402Version: 2,
              network: input.entry.network,
              chain_id: input.entry.chainId,
              contract_address: input.entry.tokenAddress,
              pay_to: input.payTo,
              coin: input.entry.coin,
            },
          },
        ],
        details: {
          id: input.paymentRequestId,
          display_items: [{ label: promiseItemLabel(input.promiseHash), amount }],
          total: { label: "Total", amount },
        },
      },
      cart_expiry: input.cartExpiry.toISOString().replace(/\.[0-9]{3}Z$/u, "Z"),
      merchant_name: input.merchantName,
    },
  };
}

/** The Cart Mandate `cart_hash`: SHA-256 of `contents` as compact JSON with sorted keys (64 hex characters). */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(sort);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) out[key] = sort((v as Record<string, unknown>)[key]);
    return out;
  };
  return JSON.stringify(sort(value));
}

export function cartHash(contents: unknown): string {
  return createHash("sha256").update(canonicalJson(contents)).digest("hex");
}
