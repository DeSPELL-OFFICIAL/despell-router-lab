import { USDC } from "@despell-lab/cmc";
import type { LogoName } from "@/lib/hsk-logos/logos";

/*
  Which of the app's logo files the /cmc page draws, chosen by checked values
  only, as hsk-logos/logos.ts does. A network by its chain id: the EVM chains
  the wrapper ranking quotes (cmc chains.ts). The USDC a buy pays with by its
  chain and address together, as the cmc package lists it. A wrapper's own
  logo is CMC's (RowView.logo, checked in the cmc package), not picked here.
  Null means no logo: the name stays as text.
*/

const CHAINS: ReadonlyMap<number, LogoName> = new Map<number, LogoName>([
  [1, "ethereum"],
  [56, "bsc"],
  [42161, "arbitrum"],
  [8453, "base"],
  [137, "polygon"],
  [10, "optimism"],
  [43114, "avalanche"],
  [57073, "ink"],
  [196, "xlayer"],
  [999, "hyperevm"],
]);

export const cmcChainLogo = (chainId: number | null | undefined): LogoName | null => (chainId == null ? null : (CHAINS.get(chainId) ?? null));

/** "usdc" only for the USDC the cmc package pays with on that chain. */
export const cmcUsdcLogo = (chainId: number, address: string | null | undefined): LogoName | null =>
  Object.hasOwn(USDC, chainId) && typeof address === "string" && USDC[chainId].address.toLowerCase() === address.toLowerCase() ? "usdc" : null;
