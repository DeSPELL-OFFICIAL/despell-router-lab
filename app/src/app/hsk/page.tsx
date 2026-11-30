import type { Metadata } from "next";
import { HskChat } from "@/components/hsk-chat/hsk-chat";
import { chatModelConfig } from "@/lib/hsk-chat/guard";
import { toolsAreStubs } from "@/lib/hsk-chat/runner";
import "@/components/landing/landing.css";
import "./hsk.css";

export const metadata: Metadata = {
  title: { absolute: "DeSpell" },
  description: "Ask for a swap. DeSpell buys a route under a best-execution promise, checks it at the same block, and you sign the verdict that decides the fee.",
};

// The model setting is read per request so a key added in Vercel takes effect without a rebuild.
export const dynamic = "force-dynamic";

export default function HskPage() {
  const config = chatModelConfig();
  const stubs = toolsAreStubs();
  const modelLabel = config.kind === "llm" ? `Model: ${config.modelId}` : config.kind === "stub" ? "Scripted model (no LLM key, local only)" : null;
  return (
    <main className="lab-main hsk-main">
      {stubs && <p className="lab-demo-note">Stand-in tools: the numbers on these cards are made up, and no card here can send a transaction.</p>}
      <HskChat modelLabel={modelLabel} toolsLabel={stubs ? "Stand-in tools" : null} />
    </main>
  );
}
