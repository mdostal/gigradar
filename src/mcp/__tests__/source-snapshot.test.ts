import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { beforeEach, expect, it, vi } from "vitest";
import { runRadar } from "../../lib/apply/runner.js";
import { loadConfig } from "../../lib/config/load.js";
import { saveConfig } from "../../lib/config/save.js";
import { gofractionalSource } from "../../lib/sources/gofractional.js";
import { VerificationChallengeError } from "../../lib/sources/verification-challenge.js";
import { listGigs } from "../../lib/store/index.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

const { browser } = vi.hoisted(() => ({ browser: vi.fn() }));
vi.mock("../../lib/auth/browser-session.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/auth/browser-session.js")>(),
  withBrowserSession: browser,
}));

useIsolatedGigradarHome();
const pages = ["cto", "engineering"].map((category) => readFileSync(
  new URL(`../../lib/sources/__tests__/fixtures/gofractional-${category}.html`, import.meta.url),
  "utf8",
));
const extractor = gofractionalSource.pageExtractor!;
const inBrowser = (script: string, html: string): unknown => runInNewContext(script, { document: parseHTML(html).document });
const settings = { sessionStatePath: "/saved.json" };
const source = { id: "gofractional", enabled: true, settings };

beforeEach(() => {
  browser.mockReset();
  saveConfig(validConfigDoc({ sources: [source] }));
});

it("imports both saved category pages through MCP with the same evaluated gigs as the source fetch", async () => {
  for (const html of pages) {
    const result = parseJsonResult(await callTool("import_source_snapshot", { sourceId: source.id, html }));
    expect(result).toMatchObject({ found: extractor.parse(html).length });
  }
  expect(browser).not.toHaveBeenCalled();
  const imported = listGigs().sort((a, b) => a.key.localeCompare(b.key));
  expect(imported).toHaveLength(3);
  expect(imported.find((gig) => gig.company === "Lantern Mill Systems")).toMatchObject({
    title: "Interim Platform Engineer",
    tier: expect.any(String),
  });

  const aggregatePage = `<html><head><title>Fractional Jobs</title></head><body>${pages
    .map((html) => parseHTML(html).document.body.innerHTML).join("")}</body></html>`;
  browser.mockImplementation((_options, read) => read({
    title: async () => "Fractional Jobs",
    evaluate: (script: string) => inBrowser(script, aggregatePage),
  }));
  const scanned = await runRadar(loadConfig());
  expect(scanned.errors).toEqual([]);
  expect(scanned.results).toHaveLength(3);
  expect(scanned.newlyInsertedKeys).toEqual([]);
  for (const { gig } of scanned.results) {
    const stored = imported.find((entry) => entry.externalId === gig.externalId);
    expect(stored).toMatchObject({
      title: gig.title, url: gig.url, company: gig.company,
      tier: gig.tier, matchedGroupIds: gig.matchedGroupIds,
      matchBand: gig.matchBand, matchScore: gig.matchScore, assessment: gig.assessment,
    });
  }
  // PANT-3103: the snapshot stores real tiers, never an unassessed yellow-0 gig.
  for (const gig of imported) {
    expect(gig.assessment).toMatch(/^(full|title-only)$/);
    expect(gig.matchBand).toEqual(expect.any(String));
  }
});

it("accepts the exact browser JSON, leaves other gigs alone and rejects verification HTML", async () => {
  const listings = inBrowser(extractor.script, pages[0]!);
  expect(listings).toEqual(extractor.parse(pages[0]!));
  await callTool("import_source_snapshot", { sourceId: source.id, html: pages[1] });
  const result = parseJsonResult(await callTool("import_source_snapshot", { sourceId: source.id, listings }));
  expect(result).toMatchObject({ found: 1, newlyInsertedKeys: ["gofractional:fractional-cto-copper-kite"] });
  expect(listGigs()).toHaveLength(3);
  expect(listGigs().every((gig) => !gig.unavailableSince)).toBe(true);
  const verification = await callTool("import_source_snapshot", {
    sourceId: source.id,
    html: "<html><head><title>Just a moment... | Cloudflare</title></head><body></body></html>",
  });
  expect(expectToolError(verification)).toContain("verification challenge");
});

it("tries the attached browser before the saved session and retains verification recovery details", async () => {
  saveConfig(validConfigDoc({ sources: [{ ...source, settings: { ...settings, cdpUrl: "http://127.0.0.1:9222" } }] }));
  browser.mockRejectedValueOnce(new VerificationChallengeError(source.id, extractor.pageUrls[0]!))
    .mockRejectedValueOnce(new Error("Saved session is unavailable"));
  const result = await runRadar(loadConfig());
  expect(browser.mock.calls.map(([options]) => options.cdpUrl)).toEqual(["http://127.0.0.1:9222", undefined]);
  expect(result.errors).toEqual([expect.objectContaining({
    outcome: "needs-sign-in",
    pageUrls: extractor.pageUrls,
    importCall: 'import_source_snapshot({ sourceId: "gofractional", listings })',
    message: expect.stringContaining("Your signed-in browser is likely fine"),
  })]);
  expect(listGigs()).toEqual([]);
});

it("reads the configured category pages without invoking the fallback when the attached browser works", async () => {
  saveConfig(validConfigDoc({ sources: [{ ...source, settings: { cdpUrl: "http://127.0.0.1:9222" } }] }));
  browser.mockImplementation(({ url }, read) => read({
    evaluate: (script: string) => inBrowser(script, pages[url.endsWith("engineering") ? 1 : 0]!),
  }));
  const result = await runRadar(loadConfig());
  expect(result.errors).toEqual([]);
  expect(result.results).toHaveLength(3);
  expect(browser.mock.calls.map(([options]) => options.url)).toEqual(extractor.pageUrls);
});
