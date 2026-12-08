// Reading a Uniswap v3 pool on X Layer at one block: the live fields the change detector compares with the card.
//
// What is read (restated from the server's v3 reading, `poolLiveDraftFrom`):
//   - the code of the pool and of both tokens, hashed with keccak256;
//   - EIP-1967 implementation and beacon slots of the pool and of each token except the wrapped native coin (WOKB is
//     a plain WETH9; its code hash is still compared). Both slots zero: `"none"` (not a proxy). A beacon proxy is not
//     followed: it reads as not read;
//   - the code hash of every implementation found;
//   - the pool's `factory()`; when it is the official factory, that factory's `owner()` is the pool's owner (zero or
//     the 0x…dEaD burn address read as `"none"`); any other factory leaves the owner not read;
//   - the pool's `fee()` (fixed per pool; the protocol's share in slot0 is the owner's, not the trader's);
//   - both tokens' balances held by the pool;
//   - paused: Uniswap v3 pools have no pause switch, always `"none"`.
// A reverted call leaves its field not read (null). Any other failure throws RpcUnavailable.

import { LIVE_NONE, type Address, type Hash, type LiveValue, type PoolLiveReading } from "./card.ts";
import { abiWord, addressOf, callOrNull, hexResult, RpcUnavailable, toHexQuantity, wordOf, type Hex, type JsonRpc, type Keccak256 } from "./rpc.ts";

/** `bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)` */
export const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** `bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1)` */
export const EIP1967_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";

export const BURN_OWNERS: readonly string[] = ["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"];

const SELECTOR = {
  factory: "0xc45a0155", // factory()
  owner: "0x8da5cb5b", // owner()
  fee: "0xddca3f43", // fee()
  balanceOf: "0x70a08231", // balanceOf(address)
} as const;

export type V3PoolTarget = {
  readonly pool: Address;
  readonly tokens: readonly [Address, Address];
  /** The official Uniswap v3 factory on this chain. */
  readonly factory: Address;
  /** The wrapped native coin (its proxy slots are not read). */
  readonly wrapped: Address;
};

const same = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

async function codeHash(rpc: JsonRpc, keccak: Keccak256, address: string, block: Hex): Promise<Hash> {
  const code = hexResult(await rpc("eth_getCode", [address, block]), "eth_getCode");
  return keccak(code).toLowerCase() as Hash;
}

async function storage(rpc: JsonRpc, address: string, slot: string, block: Hex): Promise<bigint> {
  const word = wordOf(hexResult(await rpc("eth_getStorageAt", [address, slot, block]), "eth_getStorageAt"));
  if (word === null) throw new RpcUnavailable("eth_getStorageAt: not a 32-byte word");
  return word;
}

/** EIP-1967: the implementation address, `"none"` when neither slot is set, null for a beacon or a malformed slot. */
async function proxyImplementation(rpc: JsonRpc, address: string, block: Hex): Promise<LiveValue<Address>> {
  const [implementation, beacon] = await Promise.all([
    storage(rpc, address, EIP1967_IMPLEMENTATION_SLOT, block),
    storage(rpc, address, EIP1967_BEACON_SLOT, block),
  ]);
  if (implementation !== 0n) return addressOf(implementation) as Address | null;
  return beacon === 0n ? LIVE_NONE : null;
}

async function implementationCodeHash(
  rpc: JsonRpc,
  keccak: Keccak256,
  implementation: LiveValue<Address>,
  block: Hex,
): Promise<LiveValue<Hash>> {
  if (implementation === null || implementation === LIVE_NONE) return implementation;
  return codeHash(rpc, keccak, implementation, block);
}

/** The pool's live fields at `block`. */
export async function readV3Pool(rpc: JsonRpc, keccak: Keccak256, target: V3PoolTarget, block: number): Promise<PoolLiveReading> {
  const tag = toHexQuantity(block);
  const call = (to: string, data: string) => callOrNull(rpc, { to, data }, tag);
  const holder = (token: Address): Promise<LiveValue<Address>> =>
    same(token, target.wrapped) ? Promise.resolve(LIVE_NONE) : proxyImplementation(rpc, token, tag);
  const [poolCode, token0Code, token1Code, poolImpl, token0Impl, token1Impl, factory, fee, balance0, balance1] = await Promise.all([
    codeHash(rpc, keccak, target.pool, tag),
    codeHash(rpc, keccak, target.tokens[0], tag),
    codeHash(rpc, keccak, target.tokens[1], tag),
    proxyImplementation(rpc, target.pool, tag),
    holder(target.tokens[0]),
    holder(target.tokens[1]),
    call(target.pool, SELECTOR.factory),
    call(target.pool, SELECTOR.fee),
    call(target.tokens[0], SELECTOR.balanceOf + abiWord(target.pool)),
    call(target.tokens[1], SELECTOR.balanceOf + abiWord(target.pool)),
  ]);
  let owner: LiveValue<Address> = null;
  if (same(addressOf(wordOf(factory)), target.factory)) {
    const read = addressOf(wordOf(await call(target.factory, SELECTOR.owner)));
    owner = read === null ? null : BURN_OWNERS.includes(read.toLowerCase()) ? LIVE_NONE : (read.toLowerCase() as Address);
  }
  const [poolImplCode, token0ImplCode, token1ImplCode] = await Promise.all([
    implementationCodeHash(rpc, keccak, poolImpl, tag),
    implementationCodeHash(rpc, keccak, token0Impl, tag),
    implementationCodeHash(rpc, keccak, token1Impl, tag),
  ]);
  const feeWord = wordOf(fee);
  const reserve0 = wordOf(balance0);
  const reserve1 = wordOf(balance1);
  return {
    block,
    codeHash: poolCode,
    tokenCodeHashes: [token0Code, token1Code],
    tokenImplementations: [token0Impl, token1Impl],
    tokenImplementationCodeHashes: [token0ImplCode, token1ImplCode],
    owner,
    paused: LIVE_NONE,
    feeRaw: feeWord !== null && feeWord < 1n << 24n ? feeWord.toString() : null,
    implementation: poolImpl,
    implementationCodeHash: poolImplCode,
    reservesRaw: reserve0 !== null && reserve1 !== null ? [reserve0.toString(), reserve1.toString()] : null,
  };
}

/** The block the patrol reads at: a couple of blocks behind the head, so a load-balanced RPC's slower node has it. */
export const READ_BEHIND_HEAD = 2;

export async function patrolBlock(rpc: JsonRpc): Promise<number> {
  const head = Number(BigInt(hexResult(await rpc("eth_blockNumber", []), "eth_blockNumber")));
  return Math.max(0, head - READ_BEHIND_HEAD);
}
