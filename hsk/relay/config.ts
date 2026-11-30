/*
  Relay settings. Values come only from the environment (on the server, the
  systemd EnvironmentFile); the repository and the logs hold names only.

  Without the shared secret, the router key, the registrar key, the merchant
  name and a ledger folder, the relay does not start. The settlement RPC and
  the escrow address come together or not at all: without them the relay
  lists tools and reads get_chain_config but opens no order (so it can run
  before the escrow is deployed).
*/

import { getAddress, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { RELAY_SECRET_MIN_LENGTH } from "./auth.ts";
import { HSP_QA_MCP_URL } from "./mcp-client.ts";

export const RELAY_ENV = {
  relaySecret: "HSK_RELAY_SHARED_SECRET",
  routerKey: "HSK_ROUTER_PRIVATE_KEY",
  registrarKey: "HSK_REGISTRAR_PRIVATE_KEY",
  merchantName: "HSK_MERCHANT_NAME",
  settlementRpc: "HSK_SETTLEMENT_RPC_URL",
  escrow: "HSK_ESCROW_ADDRESS",
  hspUrl: "HSK_HSP_MCP_URL",
  host: "HSK_AGENT_HOST",
  port: "HSK_AGENT_PORT",
  dataDir: "HSK_AGENT_DATA_DIR",
  ratePerMinute: "HSK_RELAY_RATE_PER_MINUTE",
} as const;

export const DEFAULT_RELAY_PORT = 3103;
/** Calls that reach HSP or the chain (orders, payment steps, tools). Status reads get READ_RATE_FACTOR times as many. */
export const DEFAULT_RATE_PER_MINUTE = 60;
/** The app's payment card reads the status every 3 seconds (20 a minute per paying person). */
export const READ_RATE_FACTOR = 10;

export type RelayConfig = {
  relaySecret: string;
  routerKey: Hex;
  registrarKey: Hex;
  merchantName: string;
  settlementRpcUrl: string | null;
  escrow: Address | null;
  hspUrl: string;
  host: string;
  port: number;
  dataDir: string;
  ratePerMinute: number;
};

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/u;

/** Whether a 32-byte hex value is a usable secp256k1 key (not zero, below the curve order). The error is never shown. */
function usableKey(key: string): boolean {
  try {
    privateKeyToAccount(key as Hex);
    return true;
  } catch {
    return false;
  }
}

function value(env: Record<string, string | undefined>, name: string): string | null {
  const v = env[name];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

/** Reads the settings. A problem names the variable and the reason, never the value. */
export function readRelayConfig(env: Record<string, string | undefined>): { ok: true; config: RelayConfig } | { ok: false; problems: string[] } {
  const problems: string[] = [];

  const relaySecret = value(env, RELAY_ENV.relaySecret);
  if (!relaySecret) problems.push(`${RELAY_ENV.relaySecret} is not set`);
  else if (relaySecret.length < RELAY_SECRET_MIN_LENGTH) problems.push(`${RELAY_ENV.relaySecret} must be at least ${RELAY_SECRET_MIN_LENGTH} characters`);

  const routerKey = value(env, RELAY_ENV.routerKey);
  if (!routerKey) problems.push(`${RELAY_ENV.routerKey} is not set`);
  else if (!HEX_32_BYTES.test(routerKey)) problems.push(`${RELAY_ENV.routerKey} must be 0x and 64 hex characters`);
  else if (!usableKey(routerKey)) problems.push(`${RELAY_ENV.routerKey} is not a valid secp256k1 private key`);

  const registrarKey = value(env, RELAY_ENV.registrarKey);
  if (!registrarKey) problems.push(`${RELAY_ENV.registrarKey} is not set`);
  else if (!HEX_32_BYTES.test(registrarKey)) problems.push(`${RELAY_ENV.registrarKey} must be 0x and 64 hex characters`);
  else if (!usableKey(registrarKey)) problems.push(`${RELAY_ENV.registrarKey} is not a valid secp256k1 private key`);

  if (routerKey && registrarKey && routerKey.toLowerCase() === registrarKey.toLowerCase()) {
    problems.push(`${RELAY_ENV.registrarKey} must differ from ${RELAY_ENV.routerKey} (the registrar is not the seller's payout key)`);
  }

  const merchantName = value(env, RELAY_ENV.merchantName);
  if (!merchantName) problems.push(`${RELAY_ENV.merchantName} is not set (the team name HSP attributes payments to)`);
  else if (merchantName.length > 100) problems.push(`${RELAY_ENV.merchantName} is longer than 100 characters`);

  const rpc = value(env, RELAY_ENV.settlementRpc);
  const escrowText = value(env, RELAY_ENV.escrow);
  if ((rpc === null) !== (escrowText === null)) problems.push(`${RELAY_ENV.settlementRpc} and ${RELAY_ENV.escrow} must be set together`);
  if (rpc && !/^https?:\/\//u.test(rpc)) problems.push(`${RELAY_ENV.settlementRpc} must be an http(s) URL`);
  if (escrowText && !isAddress(escrowText, { strict: false })) problems.push(`${RELAY_ENV.escrow} must be an EVM address`);

  const hspUrl = value(env, RELAY_ENV.hspUrl) ?? HSP_QA_MCP_URL;
  try {
    const url = new URL(hspUrl);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
      problems.push(`${RELAY_ENV.hspUrl} must be https (plain http only on this machine, for a local fake)`);
    }
  } catch {
    problems.push(`${RELAY_ENV.hspUrl} is not a URL`);
  }

  // Outside traffic arrives through a tunnel on this machine; the relay binds to loopback only and opens no port.
  const host = value(env, RELAY_ENV.host) ?? "127.0.0.1";
  if (!isLoopback(host)) problems.push(`${RELAY_ENV.host} must be a loopback address; outside traffic comes through the tunnel`);
  const portText = value(env, RELAY_ENV.port);
  const port = portText === null ? DEFAULT_RELAY_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) problems.push(`${RELAY_ENV.port} must be a TCP port`);

  const dataDir = value(env, RELAY_ENV.dataDir) ?? value(env, "STATE_DIRECTORY");
  if (!dataDir) problems.push(`${RELAY_ENV.dataDir} (or systemd StateDirectory) is not set; the register ledger needs a durable folder`);

  const rateText = value(env, RELAY_ENV.ratePerMinute);
  const ratePerMinute = rateText === null ? DEFAULT_RATE_PER_MINUTE : Number(rateText);
  if (!Number.isInteger(ratePerMinute) || ratePerMinute < 1 || ratePerMinute > 6_000) problems.push(`${RELAY_ENV.ratePerMinute} must be an integer from 1 to 6000`);

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      relaySecret: relaySecret!,
      routerKey: routerKey as Hex,
      registrarKey: registrarKey as Hex,
      merchantName: merchantName!,
      settlementRpcUrl: rpc,
      escrow: escrowText ? getAddress(escrowText) : null,
      hspUrl,
      host,
      port,
      dataDir: dataDir!,
      ratePerMinute,
    },
  };
}
