import { BASE_USDC, BASE_WETH, KNOWN_ROUTERS } from "@/lib/hsk-chat/checks";
import type { Hex } from "@/lib/hsk-chat/types";
import type { LOGO_DATA } from "./logo-data";

/*
  Which logo a checked value gets. Never by a name: a token by its chain id and address, a network by its chain id, a
  source by its exact id. Null means the card keeps its text.
*/

export type LogoName = keyof typeof LOGO_DATA;

const BASE = 8453;
const SEPOLIA = 11155111;
const HASHKEY = 177;

/** The USDC a fee is paid in on Ethereum Sepolia (hsk/src/hsp.ts). */
export const SEPOLIA_USDC: Hex = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

const TOKENS: ReadonlyMap<string, LogoName> = new Map([
  [`${BASE}:${BASE_USDC.toLowerCase()}`, "usdc"],
  [`${BASE}:${BASE_WETH.toLowerCase()}`, "weth"],
  [`${SEPOLIA}:${SEPOLIA_USDC.toLowerCase()}`, "usdc"],
]);
const CHAINS: ReadonlyMap<number, LogoName> = new Map([
  [BASE, "base"],
  [SEPOLIA, "ethereum"],
  [HASHKEY, "hashkey"],
]);
const CHAIN_NAMES: ReadonlyMap<number, string> = new Map([
  [BASE, "Base"],
  [SEPOLIA, "Ethereum Sepolia"],
  [HASHKEY, "HashKey Chain"],
]);
const VENDORS: ReadonlyMap<string, LogoName> = new Map([
  ["LI.FI", "lifi"],
  ["KyberSwap", "kyberswap"],
  ["Uniswap v3", "uniswap"],
]);
const TESTNETS: ReadonlySet<number> = new Set([SEPOLIA]);

export const tokenLogo = (chainId: number, address: string | undefined): LogoName | null => TOKENS.get(`${chainId}:${String(address).toLowerCase()}`) ?? null;
export const chainLogo = (chainId: number): LogoName | null => CHAINS.get(chainId) ?? null;
/** A network's name by its chain id alone, where no checked answer gives it. */
export const chainLabel = (chainId: number): string | null => CHAIN_NAMES.get(chainId) ?? null;
export const isTestnet = (chainId: number): boolean => TESTNETS.has(chainId);

/** A measured route's source, by its exact id. */
export const vendorLogo = (vendor: string): LogoName | null => VENDORS.get(vendor) ?? null;

/** The source of a route that is sold or sent: only when the route goes to a contract known for that source. */
export const routeLogo = (vendor: string, to: string | undefined): LogoName | null =>
  Object.hasOwn(KNOWN_ROUTERS, vendor) && KNOWN_ROUTERS[vendor].some((known) => known.toLowerCase() === String(to).toLowerCase()) ? vendorLogo(vendor) : null;
