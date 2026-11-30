"use client";

import { usePathname } from "next/navigation";

/** The words after DeSpell in the header: none on /hsk and its pages, which show DeSpell itself. */
export function brandFor(path: string | null): string | null {
  return path === "/hsk" || path?.startsWith("/hsk/") ? null : "Router Lab";
}

export function BrandSub() {
  const sub = brandFor(usePathname());
  return sub ? <span className="lab-brand-sub">{sub}</span> : null;
}
