// Tests for the free-tier long-tail and aggregator boards (PANT-1965):
// Lensa, Jooble, SimplyHired, Hiring Cafe (browser cards) and Remotive,
// Himalayas, We Work Remotely (public feeds). Every fixture is invented and
// anonymised. withBrowserSession and fetch are mocked: no browser, no network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";
import { boardListingId } from "../../store/listing-identity.js";
import { getSubmitAdapter } from "../../submit/adapter.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));

import {
  feedUrlsFrom,
  FREE_BOARD_SOURCE_IDS,
  NO_DIRECT_APPLY_LINK,
  hiringCafeReader,
  joobleReader,
  lensaReader,
  PAYWALL_PATTERN,
  parseHimalayasFeed,
  parseRemotiveFeed,
  parseWeWorkRemotelyFeed,
  simplyHiredReader,
} from "../free-boards.js";
import { lensaSource, remotiveSource, weWorkRemotelySource } from "../free-board-sources.js";
import { getSource } from "../source.js";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), "utf8");

afterEach(() => {
  withBrowserSessionMock.mockReset();
  vi.unstubAllGlobals();
});

describe("free-tier browser boards (saved pages, no network)", () => {
  it("Lensa: resolves the Greenhouse link, marks the payment-gated card paywalled, ignores header upsells and the AI Auto-Apply button", () => {
    const gigs = lensaReader.parsePage(fixture("free-board-lensa.html"));
    expect(gigs.map((g) => g.externalId)).toEqual(["a1b2c3d4e5f6a7b8", "z9y8x7w6v5u4t3s2"]);
    expect(gigs[0]).toMatchObject({
      sourceId: "lensa",
      title: "Fractional CTO",
      company: "Acme Widgets Co",
      remote: true,
      rate: { unit: "hour", min: 150, max: 190 },
      applyUrl: "https://boards.greenhouse.io/acmewidgets/jobs/4400555",
      raw: { atsId: "greenhouse:4400555" },
    });
    expect(gigs[0]!.paywalled).toBeUndefined();
    expect(gigs[1]).toMatchObject({ title: "VP of Engineering", company: "Northwind Labs", paywalled: true });
    expect(gigs[1]!.applyUrl).toBeUndefined();
    expect(boardListingId(gigs[0]!.url)).toBe("lensa:a1b2c3d4e5f6a7b8");
  });

  it("Jooble: /desc/ ids (negative ones too) and a Lever link unwrapped from the outbound redirect", () => {
    const gigs = joobleReader.parsePage(fixture("free-board-jooble.html"));
    expect(gigs.map((g) => g.externalId)).toEqual(["-1234567890123456789", "9876543210"]);
    expect(gigs[0]).toMatchObject({ title: "Interim Head of Data", company: "Globex Analytics", url: "https://jooble.org/desc/-1234567890123456789", rate: { unit: "year", min: 120_000, max: 140_000 } });
    expect(gigs[1]).toMatchObject({ applyUrl: "https://jobs.lever.co/umbrella-health/0d9c8b7a-6f5e-4d3c-2b1a-0f9e8d7c6b5a", raw: { atsId: "lever:0d9c8b7a-6f5e-4d3c-2b1a-0f9e8d7c6b5a" } });
    expect(gigs.every((g) => !g.paywalled)).toBe(true);
  });

  it("SimplyHired: an hourly contract card, and a premium-only card marked paywalled", () => {
    const gigs = simplyHiredReader.parsePage(fixture("free-board-simplyhired.html"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({ externalId: "AbCdEf123456", url: "https://www.simplyhired.com/job/AbCdEf123456", company: "Initech Systems", rate: { unit: "hour", min: 85, max: 95 } });
    expect(gigs[0]!.paywalled).toBeUndefined();
    expect(gigs[1]).toMatchObject({ externalId: "QwErTy987654", title: "Head of Security", paywalled: true });
  });

  it("Hiring Cafe: a viewjob card with an Ashby link", () => {
    const gigs = hiringCafeReader.parsePage(fixture("free-board-hiringcafe.html"));
    expect(gigs).toEqual([expect.objectContaining({
      sourceId: "hiringcafe",
      externalId: "hc7x2k9q4m",
      title: "Fractional Product Lead",
      company: "Vandelay Imports",
      url: "https://hiring.cafe/viewjob/hc7x2k9q4m",
      applyUrl: "https://jobs.ashbyhq.com/vandelay/11112222-3333-4444-5555-666677778888",
    })]);
  });
});

describe("free-tier feeds (saved responses, no network)", () => {
  it("Remotive: links back to Remotive, reads pay and contract type, resolves the Greenhouse link, skips off-board rows", () => {
    const gigs = parseRemotiveFeed(fixture("free-board-remotive.json"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({
      sourceId: "remotive",
      externalId: "2050001",
      title: "Fractional CTO",
      company: "Acme Widgets Co",
      url: "https://remotive.com/remote-jobs/software-dev/fractional-cto-2050001",
      remote: true,
      employmentType: "contract",
      rate: { unit: "hour", min: 150, max: 190 },
      postedAt: "2026-12-01T10:00:00.000Z",
      applyUrl: "https://boards.greenhouse.io/acmewidgets/jobs/4400555",
      raw: { atsId: "greenhouse:4400555" },
    });
    expect(gigs[1]).toMatchObject({ externalId: "2050002", employmentType: "full-time" });
    expect(gigs[1]!.applyUrl).toBeUndefined();
    expect(gigs[1]!.rate).toBeUndefined();
  });

  it("Himalayas: a direct Lever applicationLink becomes applyUrl; Himalayas' own page does not", () => {
    const gigs = parseHimalayasFeed(fixture("free-board-himalayas.json"));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({
      sourceId: "himalayas",
      externalId: "northwind-labs/interim-vp-engineering",
      url: "https://himalayas.app/companies/northwind-labs/jobs/interim-vp-engineering",
      company: "Northwind Labs",
      employmentType: "contract",
      rate: { unit: "year", min: 200_000, max: 240_000 },
      postedAt: new Date(1764583200 * 1000).toISOString(),
      closesAt: new Date(1767175200 * 1000).toISOString(),
      applyUrl: "https://jobs.lever.co/northwind/0d9c8b7a-6f5e-4d3c-2b1a-0f9e8d7c6b5a",
    });
    expect(gigs[0]!.raw).toMatchObject({ applyPlatform: "lever" });
    expect(gigs[1]).toMatchObject({ externalId: "vandelay-imports/fractional-cmo", employmentType: "full-time" });
    expect(gigs[1]!.applyUrl).toBeUndefined();
  });

  it("Himalayas: stores the employer's own application link, names a known ATS, and says when no link was found (PANT-3142)", () => {
    const gigs = parseHimalayasFeed(fixture("free-board-himalayas-apply-links.json"));
    const byId = Object.fromEntries(gigs.map((g) => [g.externalId, g]));
    expect(gigs).toHaveLength(5);
    // Every Himalayas page sits behind its verification check: none is read headless.
    expect(gigs.every((g) => g.visibleBrowserOnly === true)).toBe(true);

    expect(byId["globex-analytics/fractional-cfo"]).toMatchObject({
      applyUrl: "https://ats.rippling.com/globex/jobs/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d",
      raw: { applyPlatform: "rippling" },
    });
    // An employer careers page that is not a known ATS is still the apply link, with no platform.
    const umbrella = byId["umbrella-health/interim-head-of-data"]!;
    expect(umbrella.applyUrl).toBe("https://careers.umbrella-health.example/openings/interim-head-of-data");
    expect(umbrella.raw).not.toHaveProperty("applyPlatform");
    expect(umbrella.raw).not.toHaveProperty("applyLink");
    // Himalayas' own applicationLink is ignored; the ATS link in the description is used.
    expect(byId["soylent-works/fractional-cto"]).toMatchObject({
      applyUrl: "https://soylent-works.breezy.hr/p/0a1b2c3d4e5f-fractional-cto",
      raw: { applyPlatform: "breezy" },
    });
    expect(byId["massive-dynamic/fractional-coo"]).toMatchObject({ raw: { applyPlatform: "smartrecruiters" } });

    const hooli = byId["hooli/fractional-vp-sales"]!;
    expect(hooli.applyUrl).toBeUndefined();
    expect(hooli.raw).toMatchObject({ applyLink: NO_DIRECT_APPLY_LINK });
    expect(hooli.raw).not.toHaveProperty("applyPlatform");
  });

  it("Himalayas: recognises every ATS the feed names as an apply platform (PANT-3142)", () => {
    const links: Record<string, string> = {
      greenhouse: "https://boards.greenhouse.io/acme/jobs/4012345",
      lever: "https://jobs.lever.co/acme/0d9c8b7a-6f5e-4d3c-2b1a-0f9e8d7c6b5a",
      workable: "https://apply.workable.com/acme/j/AB12CD34EF/",
      ashby: "https://jobs.ashbyhq.com/acme/11112222-3333-4444-5555-666677778888",
      rippling: "https://ats.rippling.com/acme/jobs/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d",
      breezy: "https://acme.breezy.hr/p/0a1b2c3d4e5f-role",
      smartrecruiters: "https://jobs.smartrecruiters.com/Acme/744000012345678-role",
    };
    const jobs = Object.entries(links).map(([ats, link]) => ({
      title: `Role via ${ats}`, applicationLink: link, guid: `https://himalayas.app/companies/acme/jobs/role-${ats}`,
    }));
    const gigs = parseHimalayasFeed(JSON.stringify({ jobs }));
    expect(gigs.map((g) => (g.raw as { applyPlatform?: string }).applyPlatform)).toEqual(Object.keys(links));
    expect(gigs.map((g) => g.applyUrl)).toEqual(Object.values(links).map((l) => new URL(l).href));
  });

  it("We Work Remotely: splits company from role, reads pay and the Ashby link, marks a subscription-gated item paywalled, skips the plan page", () => {
    const gigs = parseWeWorkRemotelyFeed(fixture("free-board-weworkremotely.rss"));
    expect(gigs.map((g) => g.externalId)).toEqual(["initech-systems-senior-platform-engineer", "hooli-cloud-head-of-security"]);
    expect(gigs[0]).toMatchObject({
      company: "Initech Systems",
      title: "Senior Platform Engineer",
      employmentType: "contract",
      rate: { unit: "hour", min: 90, max: 110 },
      postedAt: "2026-12-01T12:00:00.000Z",
      closesAt: "2026-12-31T12:00:00.000Z",
      applyUrl: "https://jobs.ashbyhq.com/initech/11112222-3333-4444-5555-666677778888",
      raw: { region: "Anywhere in the World" },
    });
    expect(gigs[0]!.paywalled).toBeUndefined();
    expect(gigs[1]).toMatchObject({ company: "Hooli Cloud", title: "Head of Security", employmentType: "full-time", paywalled: true });
    expect(() => parseWeWorkRemotelyFeed("<html>blocked</html>")).toThrow(/not RSS/);
  });

  it("the paywall pattern takes payment gates, not free-account walls or upsell buttons", () => {
    for (const text of ["Upgrade to Premium to apply", "Premium members only", "Subscribe to apply", "Start a free trial to view this job", "Unlock this job", "Requires a paid plan", "see https://lensa.com/pricing?x"]) {
      expect(PAYWALL_PATTERN.test(text), text).toBe(true);
    }
    for (const text of ["Create a free account to apply", "Sign in to apply", "AI Auto-Apply", "Easy Apply", "Subscribe to job alerts", "Find your plan"]) {
      expect(PAYWALL_PATTERN.test(text), text).toBe(false);
    }
  });
});

describe("free-tier source fetch", () => {
  it("Remotive: one GET to the default feed, nothing clicked or posted", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(fixture("free-board-remotive.json"), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const gigs = await remotiveSource.fetch({ id: "remotive", enabled: true } as SourceConfig, {} as never);
    expect(gigs).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/remotive\.com\/api\/remote-jobs\?/);
    expect(init.method ?? "GET").toBe("GET");
  });

  it("refuses a feed that answers 402 or lands on a pricing page, and never reads it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("pay up", { status: 402 })));
    await expect(remotiveSource.fetch({ id: "remotive", enabled: true } as SourceConfig, {} as never)).rejects.toThrow(/402 Payment Required; gigradar never pays/);
    const landed = new Response("<html>plans</html>", { status: 200 });
    Object.defineProperty(landed, "url", { value: "https://weworkremotely.com/find-your-plan" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(landed));
    await expect(weWorkRemotelySource.fetch({ id: "weworkremotely", enabled: true } as SourceConfig, {} as never)).rejects.toThrow(/payment page; gigradar never pays/);
  });

  it("feed URLs from settings stay on the board's own https host and off payment routes", () => {
    const cfg = { id: "remotive", enabled: true, settings: { feedUrls: ["https://remotive.com/api/remote-jobs?search=cto", "https://evil.example/api", "http://remotive.com/api/remote-jobs", "https://remotive.com/pricing"] } } as SourceConfig;
    expect(feedUrlsFrom(cfg, "remotive.com", ["https://remotive.com/default"])).toEqual(["https://remotive.com/api/remote-jobs?search=cto"]);
    expect(feedUrlsFrom({ id: "remotive", enabled: true } as SourceConfig, "remotive.com", ["https://remotive.com/default"])).toEqual(["https://remotive.com/default"]);
  });

  it("Lensa: a page that redirects to pricing is skipped; when every page does, the scan says so instead of reading anything", async () => {
    const cfg = { id: "lensa", enabled: true, settings: { sessionStatePath: "/sessions/lensa.json" } } as SourceConfig;
    const page = { url: () => "https://lensa.com/pricing", goto: vi.fn(), evaluate: vi.fn().mockResolvedValue([]), click: vi.fn(), fill: vi.fn() };
    withBrowserSessionMock.mockImplementation(async (opts: { allowedOrigins: string[] }, fn: (p: unknown) => Promise<unknown>) => {
      expect(opts.allowedOrigins).toEqual(["lensa.com"]);
      return fn(page);
    });
    await expect(lensaSource.fetch(cfg, {} as never)).rejects.toThrow(/every page asked for payment.*gigradar never pays/);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.click).not.toHaveBeenCalled();
    expect(page.fill).not.toHaveBeenCalled();
  });
});

describe("free-only, read-only", () => {
  it("every free board is registered, and none has a SubmitAdapter (no board-side apply)", () => {
    for (const id of FREE_BOARD_SOURCE_IDS) {
      expect(getSource(id)?.id, id).toBe(id);
      expect(getSubmitAdapter(id), id).toBeUndefined();
    }
  });

  it("the free-board source code never clicks, fills, types or submits anything", () => {
    const dir = fileURLToPath(new URL("..", import.meta.url));
    for (const file of ["free-boards.ts", "free-board-sources.ts"]) {
      const text = fs.readFileSync(path.join(dir, file), "utf8");
      expect(text, file).not.toMatch(/\.(?:click|fill|type|press|check|selectOption|setInputFiles|submit)\(/);
      expect(text, file).not.toMatch(/method:\s*["'](?:POST|PUT|PATCH)/i);
    }
  });
});
