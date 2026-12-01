// Writes the platform contracts' ABIs from the Foundry build output to platform/abi/<Contract>.json, or with --check
// fails if a written ABI no longer matches the build. Build both Foundry projects first:
//   (cd reactive && forge build) && (cd reactive/reflex && forge build)
//   node reactive/platform/export-abi.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reactive = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Contract name -> Foundry project it is built in. */
export const CONTRACTS = {
  OpenFeeHook: '.',
  WatchTank: '.',
  PoolTester: '.',
  GuardedSwap: '.',
  PoolGuardV2: 'reflex',
  PoolReflexV2: 'reflex',
};

export function abiOf(name) {
  const artifact = join(reactive, CONTRACTS[name], 'out', `${name}.sol`, `${name}.json`);
  return JSON.parse(readFileSync(artifact, 'utf8')).abi;
}

export function abiPath(name) {
  return join(reactive, 'platform', 'abi', `${name}.json`);
}

function main() {
  const check = process.argv.includes('--check');
  const stale = [];
  for (const name of Object.keys(CONTRACTS)) {
    const text = `${JSON.stringify(abiOf(name), null, 2)}\n`;
    if (!check) {
      writeFileSync(abiPath(name), text);
      continue;
    }
    let written = '';
    try {
      written = readFileSync(abiPath(name), 'utf8');
    } catch {
      // missing: reported below
    }
    if (written !== text) stale.push(name);
  }
  if (stale.length) {
    console.error(`ABI out of date: ${stale.join(', ')}. Run: node reactive/platform/export-abi.mjs`);
    process.exit(1);
  }
  console.log(check ? 'ABIs match the build.' : `Wrote ${Object.keys(CONTRACTS).length} ABIs to reactive/platform/abi.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
