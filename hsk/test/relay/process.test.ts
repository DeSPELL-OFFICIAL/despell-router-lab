/*
  The relay as a process: it listens, one process per ledger folder, and no secret in its output. And the set-env tool.
*/

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey } from "viem/accounts";
import { SECRET } from "./harness.ts";

const SERVER = fileURLToPath(new URL("../../relay/server.ts", import.meta.url));
const SET_ENV = fileURLToPath(new URL("../../relay/deploy/set-env.sh", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../../relay/deploy/relay.env.example", import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

type Running = { child: ChildProcess; output: () => string; exited: Promise<number | null>; listening: Promise<boolean> };

function start(env: Record<string, string>): Running {
  // Only what the relay needs: nothing of this machine's environment reaches it.
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SERVER], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let heard: (value: boolean) => void = () => {};
  const listening = new Promise<boolean>((resolve) => (heard = resolve));
  const take = (chunk: Buffer) => {
    output += chunk.toString();
    if (output.includes('"listening"')) heard(true);
  };
  child.stdout!.on("data", take);
  child.stderr!.on("data", take);
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => {
      heard(false);
      resolve(code);
    }),
  );
  return { child, output: () => output, exited, listening };
}

test("one relay per ledger folder: the second exits 3; a killed relay leaves nothing to clean up", { timeout: 60_000 }, async () => {
  const router = generatePrivateKey();
  const registrar = generatePrivateKey();
  const dir = mkdtempSync(join(tmpdir(), "hsk-relay-process-"));
  const env = async () => ({
    HSK_RELAY_SHARED_SECRET: SECRET,
    HSK_ROUTER_PRIVATE_KEY: router,
    HSK_REGISTRAR_PRIVATE_KEY: registrar,
    HSK_MERCHANT_NAME: "Test Team",
    HSK_AGENT_DATA_DIR: dir,
    HSK_HSP_MCP_URL: "http://127.0.0.1:9/", // closed: nothing leaves this machine
    HSK_AGENT_PORT: String(await freePort()),
  });
  const running: Running[] = [];
  try {
    const first = start(await env());
    running.push(first);
    assert.equal(await first.listening, true, first.output());

    const second = start(await env());
    running.push(second);
    assert.equal(await Promise.race([second.exited, new Promise((resolve) => setTimeout(resolve, 8_000, "still running"))]), 3, second.output());
    assert.match(second.output(), /another relay is using the ledger folder/);
    assert.equal(second.output().includes('"listening"'), false);

    // Killed outright (a crash, the OOM killer): the next one starts, with no lock file to remove by hand.
    first.child.kill("SIGKILL");
    await first.exited;
    const third = start(await env());
    running.push(third);
    assert.equal(await third.listening, true, third.output());
    third.child.kill("SIGTERM");
    assert.equal(await third.exited, 0);

    for (const r of running) {
      for (const secret of [SECRET, router, registrar, router.slice(2), registrar.slice(2)]) assert.equal(r.output().includes(secret), false, "no secret in the output");
    }
  } finally {
    for (const r of running) r.child.kill("SIGKILL");
  }
});

/** How many times each stop is tried (the review found a signal right after the listening line ending the process uncleanly). */
const STOPS = Number(process.env.RELAY_STOP_ROUNDS ?? 8);

test("a signal at any moment from the listening line on ends the relay cleanly", { timeout: 180_000 }, async () => {
  const router = generatePrivateKey();
  const registrar = generatePrivateKey();
  const base = { HSK_RELAY_SHARED_SECRET: SECRET, HSK_ROUTER_PRIVATE_KEY: router, HSK_REGISTRAR_PRIVATE_KEY: registrar, HSK_MERCHANT_NAME: "Test Team", HSK_HSP_MCP_URL: "http://127.0.0.1:9/" };
  const failures: string[] = [];
  for (let i = 0; i < STOPS; i += 1) {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "hsk-relay-stop-"));
      const run = start({ ...base, HSK_AGENT_DATA_DIR: dir, HSK_AGENT_PORT: String(await freePort()) });
      try {
        assert.equal(await run.listening, true, run.output());
        // The very moment the line is seen, as a supervisor may.
        run.child.kill(signal);
        const code = await Promise.race([run.exited, new Promise((resolve) => setTimeout(resolve, 10_000, "still running"))]);
        if (code !== 0) failures.push(`${signal} #${i}: exit ${code}, ${run.output().includes("stopping") ? "stopping logged" : "no stopping line"}`);
        // A clean stop releases the ledger folder.
        const again = start({ ...base, HSK_AGENT_DATA_DIR: dir, HSK_AGENT_PORT: String(await freePort()) });
        if (!(await again.listening)) failures.push(`${signal} #${i}: the folder was not released`);
        again.child.kill("SIGTERM");
        await again.exited;
      } finally {
        run.child.kill("SIGKILL");
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("review note 7: set-env leaves no file holding the value when it fails, and points at a step that exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsk-relay-setenv-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const envFile = join(dir, "agent.env");
  writeFileSync(envFile, readFileSync(EXAMPLE, "utf8"), { mode: 0o600 });
  // The same script, with its fixed paths under a temporary folder and without the root-only steps.
  const script = readFileSync(SET_ENV, "utf8")
    .replace(/^ENV_FILE=.*$/mu, `ENV_FILE=${envFile}`)
    .replace(/^EXAMPLE=.*$/mu, `EXAMPLE=${EXAMPLE}`)
    .replace(/^\[\[ \$EUID -eq 0 \]\].*$/mu, ":")
    .replace("mktemp /etc/despell-hsk-agent/", `mktemp ${dir}/`)
    .replace(/^chown root:root.*$/mu, ":");
  const path = join(dir, "set-env.sh");
  writeFileSync(path, script);
  const run = (value: string, name: string, PATH = process.env.PATH ?? "") => spawnSync("bash", [path, name], { input: value, encoding: "utf8", env: { PATH } });
  const leftovers = () => readdirSync(dir).filter((f) => f.includes(".tmp."));

  const good = run("a/b&c\\d\n", "HSK_MERCHANT_NAME");
  assert.equal(good.status, 0, good.stderr);
  assert.match(readFileSync(envFile, "utf8"), /^HSK_MERCHANT_NAME=a\/b&c\\d$/mu);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  assert.equal((good.stdout + good.stderr).includes("a/b&c"), false, "the value is never printed");
  // Setting a value is not switching it on: the restart is named for when that is decided, not as the next step.
  assert.match(good.stdout, /^HSK_MERCHANT_NAME: set \(7 characters\)\. The running relay keeps the old value; only when it is decided to switch this on: sudo systemctl restart despell-hsk-agent$/mu);
  assert.doesNotMatch(good.stdout, /Apply:/u);
  assert.deepEqual(leftovers(), []);

  // awk writes the value and then fails (a full disk): the temporary file goes, the env file is untouched.
  const before = readFileSync(envFile, "utf8");
  writeFileSync(join(bin, "awk"), '#!/bin/sh\necho "HSK_MERCHANT_NAME=$VALUE"\nexit 1\n');
  chmodSync(join(bin, "awk"), 0o755);
  const failed = run("leaky-value\n", "HSK_MERCHANT_NAME", `${bin}:${process.env.PATH ?? ""}`);
  assert.notEqual(failed.status, 0);
  assert.deepEqual(leftovers(), []);
  assert.equal(readFileSync(envFile, "utf8"), before);

  // A name that is not a setting, and an empty value, change nothing.
  assert.equal(run("x", "HSK_NOT_A_NAME").status, 2);
  assert.equal(run("", "HSK_AGENT_PORT").status, 2);
  assert.equal(readFileSync(envFile, "utf8"), before);

  // The README section and step its message names exist.
  const named = /README\.md, \\?"([^"\\]+)\\?", step (\d+)/u.exec(readFileSync(SET_ENV, "utf8"));
  assert.ok(named, "the message names a README section and step");
  const readme = readFileSync(fileURLToPath(new URL("../../relay/README.md", import.meta.url)), "utf8");
  const section = readme.slice(readme.indexOf(`## ${named[1]}`));
  assert.ok(readme.includes(`## ${named[1]}`), named[1]);
  assert.match(section, new RegExp(`^# ${named[2]}\\) The env file`, "mu"));
});
