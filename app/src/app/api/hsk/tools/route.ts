import { HSK_TOOLS } from "@/lib/hsk/tools";

/** The six chat tools as OpenAI-style function definitions, for DeepInfra's `tools` (hsk/README.md, Tool API). */
export function GET() {
  return Response.json({ tools: HSK_TOOLS });
}
