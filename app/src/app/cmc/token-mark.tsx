"use client";

import { useCallback, useState } from "react";
import { cmcChainLogo } from "@/lib/cmc-logos";
import { LOGO_DATA } from "@/lib/hsk-logos/logo-data";

/*
  A token's mark as DeSpell draws it: the token's logo in a circle, and its
  network's logo in a small circle on the lower right. Without a logo, or when
  the picture does not load, the token's first letters stay, as before. It is
  decoration: the symbol and the network are written beside it.
*/

type Props = {
  symbol: string;
  /** A checked picture: CMC's logo for this token (RowView.logo) or one of LOGO_DATA. */
  logo?: string | null;
  /** The network drawn on the corner; an unknown one draws none. */
  chainId: number | null;
  /** "row" for the wrapper list, "card" (default) for the signing card's amounts. */
  size?: "row" | "card";
};

export function TokenMark({ symbol, logo, chainId, size = "card" }: Props) {
  const [failed, setFailed] = useState<string | null>(null);
  // A picture that failed before React attached onError (server-rendered rows) is caught when the element is attached.
  const attach = useCallback(
    (img: HTMLImageElement | null) => {
      if (img && logo && img.complete && img.naturalWidth === 0) setFailed(logo);
    },
    [logo],
  );
  const badge = cmcChainLogo(chainId);
  const showLogo = Boolean(logo) && failed !== logo;
  return (
    <span className={`cmc-mark is-${size}`} aria-hidden="true">
      {showLogo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img ref={attach} className="cmc-mark-img" src={logo!} alt="" referrerPolicy="no-referrer" onError={() => setFailed(logo!)} data-token-logo />
      ) : (
        <span className="ds-logo cmc-mark-letters" data-token-letters>
          {symbol.slice(0, 3).toUpperCase()}
        </span>
      )}
      {badge && (
        // eslint-disable-next-line @next/next/no-img-element
        <img className="cmc-mark-chain" src={LOGO_DATA[badge]} alt="" data-chain-logo={badge} />
      )}
    </span>
  );
}
