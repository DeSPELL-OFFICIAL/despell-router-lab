import type { ReactNode } from "react";
import { LOGO_DATA } from "@/lib/hsk-logos/logo-data";
import { chainLogo, isTestnet, tokenLogo, type LogoName } from "@/lib/hsk-logos/logos";

/** A logo beside a name that says the same, so it is decoration. Its picture is in the page: nothing is fetched. */
export function Logo({ name }: { name: LogoName | null }) {
  if (!name) return null;
  return (
    <span className="hsk-logo">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={LOGO_DATA[name]} alt="" width={22} height={22} data-logo={name} />
    </span>
  );
}

/** The word before a token's name where its network is a test network. */
export const testWord = (chainId: number | undefined): string => (chainId !== undefined && isTestnet(chainId) ? "test " : "");

/** An amount with its token's logo, for a token named by chain and address. */
export function TokenValue({ chainId, address, children }: { chainId: number | undefined; address: string | undefined; children: ReactNode }) {
  return (
    <>
      <Logo name={chainId === undefined ? null : tokenLogo(chainId, address)} />
      <span>{children}</span>
    </>
  );
}

/** A network's logo and name, and whether it is a test network. */
export function NetworkName({ chainId, name }: { chainId: number; name: string }) {
  return (
    <span className="hsk-net">
      <Logo name={chainLogo(chainId)} />
      {name}
      {isTestnet(chainId) && <span className="hsk-testnet">testnet</span>}
    </span>
  );
}
