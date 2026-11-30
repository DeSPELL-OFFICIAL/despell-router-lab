/*
  The HSP relay server. It runs on a fixed-IP server that HSP QA allows, as
  the systemd unit despell-hsk-agent.service. It is the only caller of HSP's
  MCP server; the app (on Vercel, whose outbound IP changes) calls this
  server over HTTPS through a tunnel, with `Authorization: Bearer <shared
  secret>`. The server binds to 127.0.0.1 only.

    node hsk/relay/server.ts           the server (exit 2 on missing or bad settings or an unreadable ledger,
                                       3 when another relay is using the ledger folder)
    node hsk/relay/server.ts --probe   joins HSP once, prints the eight tools, their input
                                       schemas and get_chain_config, and ends (no secrets needed)

  Deployment, the HTTP API and what the relay holds to: hsk/relay/README.md.
*/

import { createServer, type Server } from "node:http";
import { privateKeyToAccount } from "viem/accounts";
import { createMinuteLimiter } from "./auth.ts";
import { READ_RATE_FACTOR, RELAY_ENV, readRelayConfig } from "./config.ts";
import { openFlowStore, type FlowStore } from "./flow-store.ts";
import { acquireLedgerLock, type LedgerLock } from "./ledger-lock.ts";
import { missingHspTools, readChainConfig } from "./hsp-tools.ts";
import { createRelayHandler } from "./http.ts";
import { HSP_QA_MCP_URL, HspTransportError, createHspMcpClient } from "./mcp-client.ts";
import { createViemEscrowChain, registrarReadiness } from "./registrar.ts";
import { safeErrorText } from "./safe-error.ts";
import { createRelayService } from "./service.ts";

const POLL_EVERY_MS = 5_000;

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
}

async function probe(): Promise<void> {
  const url = process.env[RELAY_ENV.hspUrl] || HSP_QA_MCP_URL;
  const client = createHspMcpClient({ url });
  try {
    const tools = await client.listTools();
    const missing = missingHspTools(tools);
    log({ event: "probe_tools", url, count: tools.length, names: tools.map((t) => t.name), missing, all_present: missing.length === 0 });
    for (const tool of tools) log({ event: "probe_tool_schema", name: tool.name, input_schema: tool.inputSchema ?? null });
    if (missing.length > 0) {
      process.exitCode = 1;
      return;
    }
    const raw = await client.callTool("get_chain_config", {});
    const { entries, skipped } = readChainConfig(raw);
    log({ event: "probe_chain_config", raw, entries, skipped });
  } catch (error) {
    log({ event: "probe_failed", url, kind: error instanceof HspTransportError ? error.kind : null, message: safeErrorText(error, 300) });
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

/**
  Stops the relay once: no new work, the server closes, HSP's session is ended, then the process exits (5 seconds at
  most). A signal may come at any moment, also before the server listens or the timer exists, so everything it needs
  is optional, and a signal during start-up is remembered and acted on as soon as there is something to stop.
*/
function createStopper(parts: { server: Server; hsp: { close(): Promise<void> } }) {
  let stopping = false;
  return {
    timer: undefined as NodeJS.Timeout | undefined,
    requested: undefined as string | undefined,
    run(signal: string): void {
      if (stopping) return;
      stopping = true;
      this.requested = signal;
      log({ event: "stopping", signal });
      if (this.timer) clearInterval(this.timer);
      const finish = () => void parts.hsp.close().finally(() => process.exit(0));
      if (parts.server.listening) parts.server.close(finish);
      else finish();
      setTimeout(() => process.exit(0), 5_000).unref();
    },
  };
}

async function main(): Promise<void> {
  const read = readRelayConfig(process.env);
  if (!read.ok) {
    for (const problem of read.problems) console.error(`config: ${problem}`);
    console.error("the relay did not start. Put the values in the EnvironmentFile (names in relay.env.example).");
    process.exit(2);
  }
  const config = read.config;
  const router = privateKeyToAccount(config.routerKey);
  const registrar = privateKeyToAccount(config.registrarKey);
  // Before the ledger is read: whoever holds the folder is the only one to read and write it.
  let lock: LedgerLock | null;
  try {
    lock = acquireLedgerLock(config.dataDir);
  } catch (error) {
    console.error(`ledger: cannot lock the folder: ${safeErrorText(error, 300)}`);
    process.exit(2);
  }
  if (!lock) {
    console.error("ledger: another relay is using the ledger folder; one relay per folder.");
    process.exit(3);
  }
  const held = lock;
  process.on("exit", () => held.release());
  let store: FlowStore;
  try {
    store = openFlowStore(config.dataDir);
  } catch (error) {
    console.error(`ledger: ${safeErrorText(error, 300)}`);
    process.exit(2);
  }
  const hsp = createHspMcpClient({ url: config.hspUrl });
  const chain =
    config.settlementRpcUrl && config.escrow ? createViemEscrowChain({ rpcUrl: config.settlementRpcUrl, escrow: config.escrow, registrarAccount: registrar }) : null;
  const service = createRelayService({ hsp, store, chain, escrow: config.escrow, routerAccount: router, registrarAddress: registrar.address, merchantName: config.merchantName, log });
  const startedAt = new Date().toISOString();
  const handler = createRelayHandler({
    service,
    secret: config.relaySecret,
    limiter: createMinuteLimiter(config.ratePerMinute),
    readLimiter: createMinuteLimiter(config.ratePerMinute * READ_RATE_FACTOR),
    log,
    health: () => ({
      started_at: startedAt,
      router_address: router.address,
      registrar_address: registrar.address,
      escrow: config.escrow,
      orders_enabled: chain !== null,
      hsp: hsp.state(),
      flows: store.list().length,
    }),
  });

  const server = createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      log({ event: "relay_crash", message: safeErrorText(error, 300) });
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"ok":false,"error":"internal"}');
    });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  const stopper = createStopper({ server, hsp });
  process.on("SIGTERM", () => stopper.run("SIGTERM"));
  process.on("SIGINT", () => stopper.run("SIGINT"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  log({
    event: "listening",
    host: config.host,
    port: config.port,
    router_address: router.address,
    registrar_address: registrar.address,
    escrow: config.escrow,
    orders_enabled: chain !== null,
    hsp_url: config.hspUrl,
    rate_per_minute: config.ratePerMinute,
  });

  // Ready to stop from here on: a signal at any moment, also right after the line above, is a clean stop (handlers are
  // in place before anything that takes time, and before the log line says the relay listens).
  const timer = setInterval(() => {
    service.pollDue().catch((error: unknown) => log({ event: "poll_error", message: safeErrorText(error, 300) }));
  }, POLL_EVERY_MS);
  stopper.timer = timer;
  // Told to stop while starting up: the process is already on its way out.
  if (stopper.requested) {
    clearInterval(timer);
    return;
  }

  // Joins HSP once at start. If blocked (before HSP allows this IP), it only logs; nothing is retried in a loop.
  const tools = await service.listTools();
  if (!tools.body.ok) log({ event: "hsp_unavailable_at_start", error: tools.body.error, message: tools.body.message });
  if (chain) {
    try {
      const problem = await registrarReadiness(chain, { chainId: await chain.chainId(), token: await chain.escrowToken(), registrar: registrar.address });
      log({ event: "escrow_check", ok: problem === null, problem });
    } catch (error) {
      log({ event: "escrow_check", ok: false, problem: safeErrorText(error, 300) });
    }
  }
}

if (process.argv.includes("--probe")) await probe();
else await main();
