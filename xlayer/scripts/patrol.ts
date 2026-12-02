// One live patrol step for an X Layer pool, read only: reads the pool and runs the virtual round trips at one block,
// compares them with the committed card (cards/196/<pool>.json), builds the circuit's 27 pins, and asks both the
// rule function and the taped-out circuit on X Layer for the judgment. Sends no transaction and needs no key.
//
//   node scripts/patrol.ts [--pool 0x…] [--amount 1]   print the judgment (amount in USD₮0, the trade's input)
//   node scripts/patrol.ts --write                     also write the card: a first card, or the card after this step
//   node scripts/patrol.ts --check                     exit 1 when the platform would hold the trade (lane closed,
//                                                     next stage blocked, a field not read, a round trip not
//                                                     measured, or the circuit disagrees with the rule)
//   node scripts/patrol.ts --block <n> --nonce <32 hex>  replay a step's reading and probes (needs an archive RPC
//                                                     for an old block)
//
// XLAYER_RPC overrides the public RPC.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeInput, INPUT_COUNT } from "../src/bits.ts";
import { judgeOnChain, TAPED_OUT, X_LAYER_CHAIN_ID, X_LAYER_PUBLIC_RPC, XLayerReader } from "../src/onchain.ts";
import { cardAfterReading, cardText, parseCard, type Address, type PoolCard } from "../src/patrol/card.ts";
import {
  cardWriteRefusal,
  parseOperatorBlocks,
  platformHold,
  patrolPool,
  X_LAYER_SEEDED_POOL,
  X_LAYER_V3,
  type LivePatrol,
} from "../src/patrol/live.ts";
import { newProbeNonce, openingRoundTripFrom, runRoundTrips } from "../src/patrol/probe.ts";
import { patrolBlock, readV3Pool } from "../src/patrol/read.ts";
import { abiWord, addressOf, callOrNull, httpJsonRpc, toHexQuantity, wordOf, type Hex } from "../src/patrol/rpc.ts";

const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const pool = (option("--pool") ?? X_LAYER_SEEDED_POOL).toLowerCase() as Address;
if (!/^0x[0-9a-f]{40}$/u.test(pool)) throw new Error(`--pool ${pool} is not an address`);
const amountText = option("--amount") ?? "1";
if (!/^\d+(\.\d{1,6})?$/u.test(amountText)) throw new Error(`--amount ${amountText} is not a USD₮0 amount`);
const [whole, fraction = ""] = amountText.split(".");
const amountRaw = BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));

const CARDS = fileURLToPath(new URL("../cards/196/", import.meta.url));
const cardFile = `${CARDS}${pool}.json`;
const blocks = parseOperatorBlocks(JSON.parse(readFileSync(`${CARDS}operator-blocks.json`, "utf8")));

const rpcUrl = process.env.XLAYER_RPC ?? X_LAYER_PUBLIC_RPC;
const rpc = httpJsonRpc(rpcUrl);
const keccak = (data: Hex): Hex => `0x${createHash("keccak-256").update(Buffer.from(data.slice(2), "hex")).digest("hex")}`;

/** A first card's identity: the pool's tokens and fee, and the official factory's pool for them must be this pool. */
async function seedIdentity(block: number): Promise<{ tokens: readonly [Address, Address] }> {
  const tag = toHexQuantity(block);
  const view = async (to: string, data: string) => wordOf(await callOrNull(rpc, { to, data }, tag));
  const [token0, token1, fee, factory] = await Promise.all([
    view(pool, "0x0dfe1681").then(addressOf), // token0()
    view(pool, "0xd21220a7").then(addressOf), // token1()
    view(pool, "0xddca3f43"), // fee()
    view(pool, "0xc45a0155").then(addressOf), // factory()
  ]);
  if (!token0 || !token1 || fee === null || factory?.toLowerCase() !== X_LAYER_V3.factory) {
    throw new Error(`${pool} is not a pool of the official Uniswap v3 factory`);
  }
  const registered = addressOf(await view(X_LAYER_V3.factory, `0x1698ee82${abiWord(token0)}${abiWord(token1)}${abiWord(fee)}`)); // getPool
  if (registered?.toLowerCase() !== pool) throw new Error(`the factory's pool for ${token0}/${token1}/${fee} is ${registered}, not ${pool}`);
  return { tokens: [token0.toLowerCase() as Address, token1.toLowerCase() as Address] };
}

async function firstCard(nowMs: number): Promise<PoolCard> {
  const block = await patrolBlock(rpc);
  const { tokens } = await seedIdentity(block);
  const live = await readV3Pool(rpc, keccak, { pool, tokens, factory: X_LAYER_V3.factory, wrapped: X_LAYER_V3.wokb }, block);
  const wrappedIndex = tokens.findIndex((token) => token === X_LAYER_V3.wokb);
  if (wrappedIndex !== 0 && wrappedIndex !== 1) throw new Error(`${pool} has no WOKB side to run the round trip with`);
  const probes = await runRoundTrips(
    rpc,
    keccak,
    { pool, router: X_LAYER_V3.swapRouter02, wrapped: X_LAYER_V3.wokb, token: tokens[wrappedIndex === 0 ? 1 : 0], wrappedIndex },
    live,
    block,
    newProbeNonce(),
  );
  for (const probe of probes) console.log(`  round trip ${probe.size}: ${probe.status} · loss ${probe.lossBps ?? "-"}bp`);
  return cardAfterReading({
    previous: null,
    pool,
    family: "uniswap_v3",
    tokens,
    live,
    roundTripLossBps: openingRoundTripFrom(probes).lossBps,
    nowMs,
    trust: "unknown",
  });
}

function show(step: LivePatrol, card: PoolCard): void {
  const n = step.numbers;
  console.log(`block ${step.block} · card checked at block ${card.checkedBlock} (${new Date(card.checkedAtMs).toISOString()}) · stage ${card.trust}`);
  console.log(`  probe nonce ${step.probeNonce}`);
  for (const probe of step.probes) {
    console.log(`  round trip ${probe.size}: ${probe.status} · in ${probe.amountIn ?? "-"} · back ${probe.soldBack ?? "-"} · loss ${probe.lossBps ?? "-"}bp`);
  }
  console.log(
    `  loss ${n.opening.lossBps ?? "unmeasured"}bp · fee share ${n.roundTripFeeBps ?? "-"}bp · hidden ${n.hiddenLossBps ?? "-"}bp` +
      ` · sell reverted ${n.roundTrip.sellReverted ?? "unmeasured"} · code matches card ${n.codeHashMatches ?? "unread"}`,
  );
  console.log(`  changes: ${step.changes.length === 0 ? "none" : step.changes.map((c) => `${c.kind} (${c.before} → ${c.after})`).join(", ")}`);
  const vector = encodeInput(step.input);
  console.log(`  pins ${vector.toString(2).padStart(INPUT_COUNT, "0").split("").reverse().join("")} (pin 0 first) · amount ${amountText} USD₮0`);
}

async function main(): Promise<void> {
  const chainId = Number(BigInt((await rpc("eth_chainId", [])) as string));
  if (chainId !== X_LAYER_CHAIN_ID) throw new Error(`RPC is chain ${chainId}, not X Layer (196)`);
  const nowMs = Date.now();

  if (!existsSync(cardFile)) {
    if (!args.includes("--write")) throw new Error(`no card for ${pool}: run with --write to make the first one`);
    const card = await firstCard(nowMs);
    writeFileSync(cardFile, cardText(card));
    console.log(`wrote the first card ${cardFile} (stage unknown, cap 0, block ${card.checkedBlock})`);
    return;
  }

  const card = parseCard(JSON.parse(readFileSync(cardFile, "utf8")));
  const replay = option("--nonce");
  const block = option("--block");
  if (block !== undefined && !/^\d+$/u.test(block)) throw new Error(`--block ${block} is not a block number`);
  if (block !== undefined && args.includes("--write")) throw new Error("a replayed step does not write the card");
  const step = await patrolPool(rpc, keccak, card, {
    nowMs,
    blocks,
    amountRaw,
    ...(replay === undefined ? {} : { probeNonce: replay }),
    ...(block === undefined ? {} : { block: Number(block) }),
  });
  show(step, card);
  const onChain = await judgeOnChain(new XLayerReader(rpcUrl), TAPED_OUT.processor, TAPED_OUT.circuitId, step.input);
  const agree = onChain.stage === step.judgment.stage && onChain.lane === step.judgment.lane;
  console.log(`  rule: next ${step.judgment.stage}, lane ${step.judgment.lane} · circuit ${TAPED_OUT.processor} #${TAPED_OUT.circuitId}: next ${onChain.stage}, lane ${onChain.lane} · ${agree ? "agree" : "DIFFER"}`);
  const hold = agree ? platformHold(step, onChain) : "circuit_differs";
  console.log(`  platform: ${hold === null ? "the trade may go on" : `hold (${hold})`}`);

  if (args.includes("--write")) {
    const refusal = cardWriteRefusal(hold);
    if (refusal !== null) throw new Error(`not writing the card: ${refusal}`);
    const next = cardAfterReading({
      previous: card,
      pool,
      family: card.family,
      tokens: card.tokens,
      live: step.live,
      roundTripLossBps: step.numbers.opening.lossBps,
      nowMs,
      trust: step.judgment.stage,
    });
    writeFileSync(cardFile, cardText(next));
    console.log(`wrote ${cardFile} (stage ${next.trust}, block ${next.checkedBlock}, samples ${next.baseline.samples})`);
  }
  if (args.includes("--check") && hold !== null) process.exit(1);
}

await main();
