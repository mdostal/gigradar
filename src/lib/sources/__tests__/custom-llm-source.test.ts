// Tests for src/lib/sources/custom-llm-source.ts (llm-custom-sources epic).
// This file's job is ONLY the cache-then-fallback orchestration + Source
// wiring — the actual extraction/recipe logic (custom-source-recipe.ts's
// readRecipe/writeRecipe/extractWithRecipe/deriveRecipeAndExtract) is
// mocked here and tested in its own dedicated file
// (custom-source-recipe.test.ts). `playwright` is mocked (no real browser);
// no LLM SDK is ever imported by this file, since this file never calls
// one directly.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Gig, Profile, SourceConfig } from "../../types.js";
import type { CustomSourceRecipe } from "../custom-source-recipe.js";

const FAKE_CREDENTIAL = { kind: "api-key" as const, provider: "anthropic" as const, value: "fake-api-key" };

const launchMock = vi.fn();
vi.mock("playwright", () => ({
  chromium: { launch: (...args: unknown[]) => launchMock(...args) },
}));

const readRecipeMock = vi.fn();
const writeRecipeMock = vi.fn();
const extractWithRecipeMock = vi.fn();
const deriveRecipeAndExtractMock = vi.fn();
const followPaginationMock = vi.fn();
vi.mock("../custom-source-recipe.js", () => ({
  readRecipe: (...args: unknown[]) => readRecipeMock(...args),
  writeRecipe: (...args: unknown[]) => writeRecipeMock(...args),
  extractWithRecipe: (...args: unknown[]) => extractWithRecipeMock(...args),
  deriveRecipeAndExtract: (...args: unknown[]) => deriveRecipeAndExtractMock(...args),
  followPagination: (...args: unknown[]) => followPaginationMock(...args),
}));

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import { customLlmSource } from "../custom-llm-source.js";

const PROFILE: Profile = { name: "Jane Doe", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "America/Chicago" };

const FAKE_RECIPE: CustomSourceRecipe = {
  listItemSelector: ".job-card",
  titleSelector: "h3",
  urlSelector: "a",
  derivedAt: "2026-01-01T00:00:00.000Z",
};

const FAKE_GIGS: Gig[] = [{ sourceId: "example-board", externalId: "https://example.com/1", title: "Fractional CFO", url: "https://example.com/1" }];

function customSourceCfg(settings: Record<string, unknown> = {}): SourceConfig {
  return { id: "example-board", enabled: true, kind: "custom-llm", settings: { url: "https://example.com/jobs", ...settings } };
}

function setUpFakeBrowser() {
  const page = { goto: vi.fn().mockResolvedValue(undefined), waitForLoadState: vi.fn().mockResolvedValue(undefined) };
  const browser = { newPage: vi.fn().mockResolvedValue(page), close: vi.fn().mockResolvedValue(undefined) };
  launchMock.mockResolvedValue(browser);
  return { browser, page };
}

describe("a Workday career site (#463)", () => {
  const url = "https://acme.wd5.myworkdayjobs.com/en-US/Careers";
  const job = { title: "Adjunct Instructor", externalPath: "/job/Main-Campus/Adjunct-Instructor_JR1" };

  it("is read from Workday's endpoint with no credential, browser or recipe", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total: 1, jobPostings: [job] }));
    const gigs = await customLlmSource.fetch(customSourceCfg({ url }), PROFILE);
    expect(gigs).toMatchObject([{ sourceId: "example-board", title: "Adjunct Instructor" }]);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/Careers/jobs");
    expect(launchMock).not.toHaveBeenCalled();
    expect(readRecipeMock).not.toHaveBeenCalled();
    expect(deriveRecipeAndExtractMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it("uses the signed-in browser instead when the source is set to", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    withBrowserSessionMock.mockResolvedValue(FAKE_GIGS);
    const cfg = customSourceCfg({ url, customAuth: "browser-session", sessionStatePath: "/x.json", allowedOrigins: ["myworkdayjobs.com"] });
    await expect(customLlmSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL)).resolves.toEqual(FAKE_GIGS);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });
});

beforeEach(() => {
  launchMock.mockReset();
  readRecipeMock.mockReset();
  writeRecipeMock.mockReset();
  extractWithRecipeMock.mockReset();
  deriveRecipeAndExtractMock.mockReset();
  withBrowserSessionMock.mockReset();
  followPaginationMock.mockReset();
  // Default: pass the first-page gigs through unchanged -- most tests here
  // aren't exercising pagination itself (that's custom-source-recipe.test.ts's
  // job); this file only needs to prove followPagination() is CALLED with
  // the right args, not re-test its own internal logic.
  followPaginationMock.mockImplementation((_page: unknown, _sourceId: string, _recipe: unknown, gigs: unknown) => Promise.resolve(gigs));
});

describe("customLlmSource.fetch: settings.url", () => {
  it("throws a specific, actionable error (before ever launching a browser) when settings.url is missing", async () => {
    const cfg: SourceConfig = { id: "example-board", enabled: true, kind: "custom-llm", settings: {} };

    await expect(customLlmSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/missing settings\.url/);
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("navigates to the exact configured url", async () => {
    const { page } = setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    await customLlmSource.fetch(customSourceCfg({ url: "https://example.com/truck-jobs" }), PROFILE, FAKE_CREDENTIAL);

    expect(page.goto).toHaveBeenCalledWith("https://example.com/truck-jobs");
  });

  it("waits for the page to go networkidle before extracting -- live-verified against gun-io: without this, a client-rendered SPA's data hasn't painted yet when the DOM is read", async () => {
    const { page } = setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(page.waitForLoadState).toHaveBeenCalledWith("networkidle", expect.objectContaining({ timeout: expect.any(Number) }));
  });

  it("does not let a networkidle timeout (a site that never fully quiesces) abort extraction", async () => {
    const { page } = setUpFakeBrowser();
    page.waitForLoadState.mockRejectedValue(new Error("Timeout 8000ms exceeded"));
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    const gigs = await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(gigs).toBe(FAKE_GIGS);
  });
});

describe("customLlmSource.fetch: cache-hit fast path (no LLM derivation)", () => {
  it("returns extractWithRecipe()'s result directly and never calls deriveRecipeAndExtract()/writeRecipe() when a cached recipe still matches", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    const gigs = await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(gigs).toBe(FAKE_GIGS);
    expect(extractWithRecipeMock).toHaveBeenCalledWith(expect.anything(), "example-board", FAKE_RECIPE);
    expect(deriveRecipeAndExtractMock).not.toHaveBeenCalled();
    expect(writeRecipeMock).not.toHaveBeenCalled();
  });

  it("succeeds via the cached recipe even with NO credential supplied -- one is only needed on the LLM-derivation fallback", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    const gigs = await customLlmSource.fetch(customSourceCfg(), PROFILE, undefined);

    expect(gigs).toBe(FAKE_GIGS);
    expect(deriveRecipeAndExtractMock).not.toHaveBeenCalled();
  });
});

describe("customLlmSource.fetch: cache-miss / stale-recipe fallback to LLM derivation", () => {
  it("calls deriveRecipeAndExtract() and writeRecipe() when no recipe is cached yet", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(undefined);
    deriveRecipeAndExtractMock.mockResolvedValue({ gigs: FAKE_GIGS, recipe: FAKE_RECIPE });

    const gigs = await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(extractWithRecipeMock).not.toHaveBeenCalled();
    expect(deriveRecipeAndExtractMock).toHaveBeenCalledWith(expect.anything(), "example-board", undefined, FAKE_CREDENTIAL);
    expect(writeRecipeMock).toHaveBeenCalledWith("example-board", FAKE_RECIPE);
    expect(gigs).toBe(FAKE_GIGS);
  });

  it("calls deriveRecipeAndExtract() and overwrites the cache when extractWithRecipe() returns null (stale recipe)", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(null);
    const freshRecipe: CustomSourceRecipe = { ...FAKE_RECIPE, listItemSelector: ".new-card-class" };
    deriveRecipeAndExtractMock.mockResolvedValue({ gigs: FAKE_GIGS, recipe: freshRecipe });

    const gigs = await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(deriveRecipeAndExtractMock).toHaveBeenCalled();
    expect(writeRecipeMock).toHaveBeenCalledWith("example-board", freshRecipe);
    expect(gigs).toBe(FAKE_GIGS);
  });

  it("passes settings.hint through to deriveRecipeAndExtract()", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(undefined);
    deriveRecipeAndExtractMock.mockResolvedValue({ gigs: FAKE_GIGS, recipe: FAKE_RECIPE });

    await customLlmSource.fetch(customSourceCfg({ hint: "this is a truck-driving jobs board" }), PROFILE, FAKE_CREDENTIAL);

    expect(deriveRecipeAndExtractMock).toHaveBeenCalledWith(expect.anything(), "example-board", "this is a truck-driving jobs board", FAKE_CREDENTIAL);
  });

  it("throws a specific error and never calls deriveRecipeAndExtract() when credential is missing and there's no usable cached recipe", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(undefined);

    await expect(customLlmSource.fetch(customSourceCfg(), PROFILE, undefined)).rejects.toThrow(/no LLM credential was supplied/);
    expect(deriveRecipeAndExtractMock).not.toHaveBeenCalled();
  });
});

describe("customLlmSource.fetch: headless chromium.launch(), closed on every exit path", () => {
  it("launches headless chromium.launch() -- not headed, not real-chrome.ts", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(launchMock).toHaveBeenCalledWith({ headless: true });
  });

  it("closes the browser even when deriveRecipeAndExtract() throws", async () => {
    const { browser } = setUpFakeBrowser();
    readRecipeMock.mockReturnValue(undefined);
    deriveRecipeAndExtractMock.mockRejectedValue(new Error("simulated derivation failure"));

    await expect(customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL)).rejects.toThrow("simulated derivation failure");

    expect(browser.close).toHaveBeenCalledTimes(1);
  });
});

describe("customLlmSource.fetch: pagination is delegated to followPagination()", () => {
  it("calls followPagination() with the recipe + first-page gigs on a cache hit, and returns its result", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);
    const paginatedGigs: Gig[] = [
      ...FAKE_GIGS,
      { sourceId: "example-board", externalId: "https://example.com/2", title: "Page 2 listing", url: "https://example.com/2" },
    ];
    followPaginationMock.mockResolvedValue(paginatedGigs);

    const gigs = await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(followPaginationMock).toHaveBeenCalledWith(expect.anything(), "example-board", FAKE_RECIPE, FAKE_GIGS);
    expect(gigs).toBe(paginatedGigs);
  });

  it("calls followPagination() with the freshly-derived recipe + gigs on a cache-miss LLM derivation", async () => {
    setUpFakeBrowser();
    readRecipeMock.mockReturnValue(undefined);
    deriveRecipeAndExtractMock.mockResolvedValue({ gigs: FAKE_GIGS, recipe: FAKE_RECIPE });

    await customLlmSource.fetch(customSourceCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(followPaginationMock).toHaveBeenCalledWith(expect.anything(), "example-board", FAKE_RECIPE, FAKE_GIGS);
  });
});

describe("customLlmSource.fetch: settings.customAuth === \"browser-session\"", () => {
  function authedCfg(settings: Record<string, unknown> = {}): SourceConfig {
    return customSourceCfg({
      customAuth: "browser-session",
      sessionStatePath: "/fake/monster-session.json",
      allowedOrigins: ["monster.com"],
      ...settings,
    });
  }

  it("routes to withBrowserSession() instead of chromium.launch(), with the resolved allowedOrigins/sessionStatePath/sessionBackend", async () => {
    withBrowserSessionMock.mockResolvedValue(FAKE_GIGS);

    const gigs = await customLlmSource.fetch(authedCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(launchMock).not.toHaveBeenCalled();
    expect(withBrowserSessionMock).toHaveBeenCalledTimes(1);
    const [options] = withBrowserSessionMock.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(options.sourceId).toBe("example-board");
    expect(options.storageStatePathSetting).toBe("/fake/monster-session.json");
    expect(options.allowedOrigins).toEqual(["monster.com"]);
    expect(options.sessionBackend).toBe("local");
    expect(options.url).toBe("https://example.com/jobs");
    expect(gigs).toBe(FAKE_GIGS);
  });

  it("isAuthenticated always resolves true -- no source-specific auth-failure check exists for an arbitrary custom site", async () => {
    withBrowserSessionMock.mockResolvedValue(FAKE_GIGS);

    await customLlmSource.fetch(authedCfg(), PROFILE, FAKE_CREDENTIAL);

    const [options] = withBrowserSessionMock.mock.calls[0] as [{ isAuthenticated: () => Promise<boolean> }, unknown];
    await expect(options.isAuthenticated()).resolves.toBe(true);
  });

  it.each(["portunus", "pantheon"])("uses the %s session backend without demanding a local path", async (sessionBackend) => {
    const cfg = authedCfg({ sessionBackend });
    delete cfg.settings?.sessionStatePath;
    await customLlmSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL);

    const [options] = withBrowserSessionMock.mock.calls[0]!;
    expect(options.sessionBackend).toBe(sessionBackend);
    expect(options.storageStatePathSetting).toBeUndefined();
  });

  it("throws a specific error (before calling withBrowserSession()) when settings.sessionStatePath is missing", async () => {
    const cfg = customSourceCfg({ customAuth: "browser-session", allowedOrigins: ["monster.com"] });

    await expect(customLlmSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/missing settings\.sessionStatePath/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });

  it("throws a specific error (before calling withBrowserSession()) when there's no allowedOrigins from either the static registry or settings", async () => {
    const cfg = customSourceCfg({ customAuth: "browser-session", sessionStatePath: "/fake/monster-session.json" });

    await expect(customLlmSource.fetch(cfg, PROFILE, FAKE_CREDENTIAL)).rejects.toThrow(/no origin allowlist registered/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });

  it("the withBrowserSession() callback runs the SAME cache-then-derive extraction as the no-auth path", async () => {
    const fakePage = { fakePage: true, waitForLoadState: vi.fn().mockResolvedValue(undefined) };
    withBrowserSessionMock.mockImplementation(async (_options: unknown, run: (page: unknown) => Promise<Gig[]>) => run(fakePage));
    readRecipeMock.mockReturnValue(FAKE_RECIPE);
    extractWithRecipeMock.mockResolvedValue(FAKE_GIGS);

    const gigs = await customLlmSource.fetch(authedCfg(), PROFILE, FAKE_CREDENTIAL);

    expect(extractWithRecipeMock).toHaveBeenCalledWith(fakePage, "example-board", FAKE_RECIPE);
    expect(gigs).toBe(FAKE_GIGS);
  });
});
