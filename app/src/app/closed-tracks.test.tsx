import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { GIWA_SEPOLIA } from "@/lib/swap/chains";
import { NAMES } from "@/lib/track-names.fixture";

/*
  Behind the proxy, the closed pages refuse on their own first line as well: a page rendered at build time leaves nothing
  to serve, and a request that reaches the page reads nothing outside.
*/

vi.mock("next/font/google", () => ({ Geist: () => ({ variable: "sans" }), Geist_Mono: () => ({ variable: "mono" }) }));
// /cmc waits for a request (connection()) before it measures; outside one that call throws before the page renders.
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), connection: async () => {} }));

const fetchSpy = vi.fn(async () => {
  throw new Error("a closed page reached for the network");
});

beforeEach(() => {
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubEnv("CMC_PRO_API_KEY", "test-value");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type AnyPage = (props: never) => unknown;
const props = { params: Promise.resolve({ pool: GIWA_SEPOLIA.pool.address }), searchParams: Promise.resolve({}) } as never;
const digestOf = async (page: AnyPage) => {
  try {
    await page(props);
    return "rendered";
  } catch (err) {
    return String((err as { digest?: string }).digest ?? err);
  }
};

const PAGES: Record<string, () => Promise<{ default: AnyPage; metadata?: unknown }>> = {
  "/ethglobal": () => import("./ethglobal/page"),
  "/swap": () => import("./swap/page"),
  "/card": () => import("./card/page"),
};

describe("closed pages", () => {
  for (const [path, load] of Object.entries(PAGES)) {
    it(`${path} is not found, and reads nothing outside`, async () => {
      const page = await load();
      expect(page.metadata, "a closed page's title would stay in its prerendered 404").toEqual({});
      expect(await digestOf(page.default)).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 60_000);
  }

  it("the home page goes to /hsk for now", async () => {
    expect(await digestOf((await import("./page")).default)).toBe("NEXT_REDIRECT;replace;/hsk;307;");
  });
});

describe("open pages", () => {
  async function html(node: React.ReactNode) {
    const { default: RootLayout } = await import("./layout");
    return renderToStaticMarkup(<RootLayout params={Promise.resolve({})}>{node}</RootLayout>);
  }

  it("/reactive is open, with its own title", async () => {
    const page = await import("./reactive/page");
    expect(page.metadata.title).toBe("On-chain reflex · Reactive Omni");
    expect(await digestOf(page.default)).toBe("rendered");
  }, 60_000);

  it("/cmc is open, with its own title", async () => {
    const page = await import("./cmc/page");
    expect(page.metadata.title).toBe("CoinMarketCap API");
    // CoinMarketCap does not answer here (fetch throws), so the page renders its error state.
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await digestOf(page.default)).toBe("rendered");
    expect(fetchSpy).toHaveBeenCalled();
    quiet.mockRestore();
  }, 60_000);

  it("/xlayer and its pool page are open, with their own titles, and read nothing outside on the server", async () => {
    const page = await import("./xlayer/page");
    expect(page.metadata.title).toBe("X Layer TapeOut");
    expect(await digestOf(page.default)).toBe("rendered");
    const pool = await import("./xlayer/pools/[pool]/page");
    expect(pool.metadata.title).toBe("Live pool judgment · X Layer TapeOut");
    const { SEEDED_POOL } = await import("@/lib/circuit/live-judgment");
    const seeded = { params: Promise.resolve({ pool: SEEDED_POOL.card.pool }), searchParams: Promise.resolve({}) } as never;
    expect(await Promise.resolve(pool.default(seeded)).then(() => "rendered")).toBe("rendered");
    // a pool with no X Layer card (the Giwa Sepolia one) is still not found
    expect(await digestOf(pool.default)).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 60_000);

  it("/hsk and its metadata name no other track", async () => {
    const page = await import("./hsk/page");
    const out = await html(page.default());
    expect(out).toContain("DeSpell");
    expect(out).not.toMatch(NAMES);
    expect(JSON.stringify(page.metadata)).not.toMatch(NAMES);
  });

  it("/hsk/proof and its metadata name no other track", async () => {
    const page = await import("./hsk/proof/page");
    const out = await html(await page.default());
    expect(out).toContain("best-execution");
    expect(out).not.toMatch(NAMES);
    expect(JSON.stringify(page.metadata)).not.toMatch(NAMES);
  });

  it("the site's own metadata is about the swap demo", async () => {
    const { metadata } = await import("./layout");
    expect(JSON.stringify(metadata)).not.toMatch(NAMES);
    expect(JSON.stringify(metadata)).not.toMatch(/hackathon demos/iu);
    expect(metadata.description).toMatch(/best-execution/u);
  });
});
