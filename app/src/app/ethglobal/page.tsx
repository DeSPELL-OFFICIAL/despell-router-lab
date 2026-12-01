import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ContestPlaceholder } from "@/components/shell/contest-placeholder";
import { isOpen } from "@/lib/open-tracks";

export const metadata: Metadata = isOpen("ethglobal") ? { title: "ETHGlobal Agentic Markets" } : {};

export default function Page() {
  if (!isOpen("ethglobal")) notFound();
  return <ContestPlaceholder slug="ethglobal" />;
}
