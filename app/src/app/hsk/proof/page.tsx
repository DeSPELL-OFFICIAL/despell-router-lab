import type { Metadata } from "next";
import { ProofView } from "@/components/hsk-proof/proof-view";
import { proof } from "@/lib/hsk-proof/proof";
import { proofReport } from "@/lib/hsk-proof/read";

export const metadata: Metadata = {
  title: "On-chain proof · best-execution route market",
  description: "Every transaction behind the best-execution route market, with its explorer link and its status read from the chain. What does not exist yet says so.",
};

// Statuses are read from the chains on request (one report is shared for a minute, lib/hsk-proof/read.ts).
export const dynamic = "force-dynamic";

export default async function HskProofPage() {
  return <ProofView file={proof} report={await proofReport()} hspLive={process.env.HSK_HSP_MODE?.trim() === "relay"} />;
}
