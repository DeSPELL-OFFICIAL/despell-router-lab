import type { Metadata } from "next";
import { HskChat } from "@/components/hsk-chat/hsk-chat";
import { chatModelConfig } from "@/lib/hsk-chat/guard";
import { toolsAreStubs } from "@/lib/hsk-chat/runner";
import "./hsk.css";

export const metadata: Metadata = {
  title: "Best-execution route market",
  description: "Chat with a buying agent: a seller router promises best execution, you pay through HSP, the agent checks the promise at the same block, and you sign the verdict recorded on HashKey Chain.",
};

// The model setting is read per request so a key added in Vercel takes effect without a rebuild.
export const dynamic = "force-dynamic";

export default function HskPage() {
  const config = chatModelConfig();
  const stubs = toolsAreStubs();
  const modelLabel = config.kind === "llm" ? `Model: ${config.modelId}` : config.kind === "stub" ? "Scripted model (no LLM key, local only)" : null;
  return (
    <main className="lab-main hsk-main">
      <div style={{ display: "grid", gap: 12 }}>
        <p className="lab-eyebrow">HashKey Chain · best-execution route market</p>
        <h1 className="lab-h1">
          Buy a swap route under a promise, and <em>check the promise yourself</em>.
        </h1>
        <p className="lab-lede">
          A seller router promises the best route at one Base block. You pay its fee through HSP, the agent simulates every route at that same block, and your signed
          verdict splits the fee and is recorded on HashKey Chain. The model only talks and picks the next step; each card carries the tools&apos; values and checks them.
        </p>
        {stubs && (
          <p className="lab-demo-note">Stand-in tools: the numbers on these cards are made up, and no card here can send a transaction.</p>
        )}
      </div>
      <HskChat modelLabel={modelLabel} toolsLabel={stubs ? "Stand-in tools" : null} />
    </main>
  );
}
