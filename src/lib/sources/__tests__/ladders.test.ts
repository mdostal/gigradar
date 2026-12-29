// Tests for src/lib/sources/ladders.ts (PANT-1960). Every fixture is
// invented: no real employer, listing or person. withBrowserSession is
// mocked, so no browser launches and no network is touched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../../types.js";
import { boardListingId } from "../../store/listing-identity.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));
const listGigsMock = vi.fn((): unknown[] => []);
vi.mock("../../store/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../store/index.js")>()),
  listGigs: () => listGigsMock(),
}));

import {
  canonicalLaddersUrl,
  isLaddersAlertEmail,
  laddersJobId,
  laddersSource,
  mergeLaddersJobPages,
  parseLaddersAlertEmail,
  parseLaddersJobPage,
  parseLaddersPage,
  parseLaddersPay,
} from "../ladders.js";
import { checkNotPaywalled } from "../../apply/autofire.js";
import { applyTargetUrl } from "../../apply/job-url.js";
import type { StoredGig } from "../../store/index.js";
import { getSource } from "../source.js";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), "utf8");

afterEach(() => {
  withBrowserSessionMock.mockReset();
  listGigsMock.mockReset();
  listGigsMock.mockReturnValue([]);
});

describe("Ladders job ids and URLs", () => {
  it("reads the job id from the job path, a query parameter, or a wrapped click-tracking link", () => {
    expect(laddersJobId("https://www.theladders.com/job/vp-engineering-acme-remote_5550001")).toBe("5550001");
    expect(laddersJobId("https://www.theladders.com/job/vp-engineering-acme-remote_5550001/apply?x=1")).toBe("5550001");
    expect(laddersJobId("https://www.theladders.com/jobs/apply?jobId=5550009")).toBe("5550009");
    expect(laddersJobId("https://click.theladders.com/ls/click?url=https%3A%2F%2Fwww.theladders.com%2Fjob%2Fcto-x_7770001")).toBe("7770001");
    expect(laddersJobId("https://www.linkedin.com/jobs/view/externalApply/123?url=https%3A%2F%2Fwww.theladders.com%2Fjob%2Fcto-x_7770001%3Futm_source%3Dlinkedin")).toBe("7770001");
    expect(laddersJobId("https://www.theladders.com/premium/upgrade")).toBeUndefined();
    expect(laddersJobId("https://example.com/job/thing_5550001")).toBeUndefined();
  });

  it("canonicalises to the job page without query, and the store keys it as ladders:<id>", () => {
    const url = canonicalLaddersUrl("https://www.theladders.com/job/cto-x_7770001/apply?utm_source=email");
    expect(url).toBe("https://www.theladders.com/job/cto-x_7770001");
    expect(boardListingId(url!)).toBe("ladders:7770001");
    expect(boardListingId("https://theladders.com/job/cto-x_7770001?utm_source=linkedin")).toBe("ladders:7770001");
  });

  it("parses Ladders pay ranges and leaves an ambiguous figure unset", () => {
    expect(parseLaddersPay("$220K - $260K")).toEqual({ unit: "year", min: 220_000, max: 260_000 });
    expect(parseLaddersPay("$200K+")).toEqual({ unit: "year", min: 200_000 });
    expect(parseLaddersPay("Est. $150 /hr")).toEqual({ unit: "hour", min: 150 });
    expect(parseLaddersPay("$150,000 to $175,000 per year")).toEqual({ unit: "year", min: 150_000, max: 175_000 });
    expect(parseLaddersPay("$500")).toBeUndefined();
    expect(parseLaddersPay("Competitive")).toBeUndefined();
  });

  it.each([
    ["$150,000 - $180,000k/yr", 150_000, 180_000],
    ["$150,000k - $180,000k", 150_000, 180_000],
    ["$150K - $180,000", 150_000, 180_000],
    ["$150K - $200K", 150_000, 200_000],
    ["$150K - 180,000", 150_000, 180_000],
    ["$150,000 - 180,000k/yr", 150_000, 180_000],
    ["$150K to 180000 per year", 150_000, 180_000],
    ["$150K - $200", 150_000, 200_000],
    ["$1.2M - $1,500,000", 1_200_000, 1_500_000],
  ])("applies a suffix only to a figure that is not already in full: %s", (text, min, max) => {
    expect(parseLaddersPay(text)).toEqual({ unit: "year", min, max });
  });

  it.each(["$150K - 401k match", "$150K - 40 hours a week", "$150K - 2026 start"])(
    "does not read a number without a dollar sign as pay unless it is written in full: %s", (text) => {
      expect(parseLaddersPay(text)).toEqual({ unit: "year", min: 150_000 });
    });

  it.each<[string, ReturnType<typeof parseLaddersPay>]>([
    // Not between one and three times the first figure.
    ["$150K - 1,000 employees", { unit: "year", min: 150_000 }],
    ["$150K - 5,000+ employees", { unit: "year", min: 150_000 }],
    ["$150K - 1,000 per week", { unit: "year", min: 150_000 }],
    ["$150K - 1,000 per month", { unit: "year", min: 150_000 }],
    ["$100/hr - 1,000 hour contract", { unit: "hour", min: 100 }],
    ["$95/hr - 2,000 hours", { unit: "hour", min: 95 }],
    ["$90/hr - 9,000 students", { unit: "hour", min: 90 }],
    ["$95/hr - 1,200/hr", { unit: "hour", min: 95 }],
    ["$150K - 1,000,000 requests", { unit: "year", min: 150_000 }],
    ["$8,000/month - 96,000", { unit: "month", min: 8_000 }],
    ["$95/hr - 10,000", { unit: "hour", min: 95 }],
    // Another period than the first figure's.
    ["$95/hr - 190,000/yr", { unit: "hour", min: 95 }],
    ["$8,000/month - 96,000/yr", { unit: "month", min: 8_000 }],
    ["$8,000/month - 20,000/yr", { unit: "month", min: 8_000 }],
    // Followed by something that is not about pay.
    ["$120K - 300,000 patients served", { unit: "year", min: 120_000 }],
    ["$150K - 200,000 plus employees", { unit: "year", min: 150_000 }],
    ["$150K - 180,000 Staff Software Engineer", { unit: "year", min: 150_000 }],
    ["$150K - 200,000 employees", { unit: "year", min: 150_000 }],
    ["$150K - 200,000+ global employees", { unit: "year", min: 150_000 }],
    ["$150K - 200,000-person company", { unit: "year", min: 150_000 }],
    ["$80K - 100,000 to 200,000 employees", { unit: "year", min: 80_000 }],
    ["$80K - 100,000 - 200,000 employees", { unit: "year", min: 80_000 }],
    ["$5K/month - 7,500 staff", { unit: "month", min: 5_000 }],
    // No comma, suffix or unit of its own.
    ["$95/hr - 94105", { unit: "hour", min: 95 }],
    ["$50K - 94105", { unit: "year", min: 50_000 }],
    ["$50K - 94000", { unit: "year", min: 50_000 }],
    ["$50K - 94105, CA", { unit: "year", min: 50_000 }],
    ["$150K - 180000", { unit: "year", min: 150_000 }],
    ["$8,000 per month - 02139", { unit: "month", min: 8_000 }],
    ["$50K - 94105-1234", { unit: "year", min: 50_000 }],
    ["$1,500/month - 2026", { unit: "month", min: 1_500 }],
  ])("drops a second figure without a dollar sign that is not the top of the range: %s", (text, rate) => {
    expect(parseLaddersPay(text)).toEqual(rate);
  });

  it.each<[string, ReturnType<typeof parseLaddersPay>]>([
    ["$5K - 7,500 per month", { unit: "month", min: 5_000, max: 7_500 }],
    ["$5K - 7,500", { unit: "year", min: 5_000, max: 7_500 }],
    ["$1,000/hr - 1,200/hr", { unit: "hour", min: 1_000, max: 1_200 }],
    ["$150K - 180,000 USD", { unit: "year", min: 150_000, max: 180_000 }],
    ["$150K - 180,000, remote", { unit: "year", min: 150_000, max: 180_000 }],
    ["$150K - 180,000 | Remote", { unit: "year", min: 150_000, max: 180_000 }],
    ["$150K - 180,000 - Remote", { unit: "year", min: 150_000, max: 180_000 }],
    ["$150K - 180,000 plus bonus, 5,000 employees", { unit: "year", min: 150_000, max: 180_000 }],
    ["$65,000 - 72500 per year", { unit: "year", min: 65_000, max: 72_500 }],
  ])("keeps a second figure without a dollar sign as written, without the first figure's suffix: %s", (text, rate) => {
    expect(parseLaddersPay(text)).toEqual(rate);
  });
});

describe("Ladders matches page", () => {
  it("turns a saved matches page with invented listings into gigs, closed state included, upsells ignored", () => {
    const gigs = parseLaddersPage(fixture("ladders-matches.html"));
    expect(gigs.map((g) => ({ ...g, raw: undefined }))).toEqual([
      {
        sourceId: "ladders", externalId: "5550001", title: "VP of Engineering",
        url: "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001",
        company: "Acme Widgets Co", rate: { unit: "year", min: 220_000, max: 260_000 }, remote: true, raw: undefined,
      },
      {
        sourceId: "ladders", externalId: "5550002", title: "Fractional CTO",
        url: "https://www.theladders.com/job/fractional-cto-northwind-labs-new-york-ny_5550002",
        company: "Northwind Labs", rate: { unit: "hour", min: 150 }, remote: false, raw: undefined,
      },
      {
        sourceId: "ladders", externalId: "5550003", title: "Head of Data",
        url: "https://www.theladders.com/job/head-of-data-globex-chicago-il_5550003",
        company: "Globex Analytics", closed: true, raw: undefined,
      },
    ]);
  });

  it("is registered as a browser-preferred incremental source with a page extractor", () => {
    expect(getSource("ladders")).toBe(laddersSource);
    expect(laddersSource.browserPreferred).toBe(true);
    expect(laddersSource.incremental).toBe(true);
    expect(laddersSource.pageExtractor?.allowedOrigins).toEqual(["theladders.com"]);
    expect(laddersSource.pageExtractor?.pageUrls.every((u) => u.startsWith("https://www.theladders.com/"))).toBe(true);
  });
});

describe("laddersSource.fetch", () => {
  const cfg: SourceConfig = { id: "ladders", enabled: true, settings: { sessionStatePath: "/sessions/ladders.json" } } as SourceConfig;

  it("reads both pages through a theladders.com-scoped session and normalizes the cards", async () => {
    const cards = [{ href: "/job/vp-x_5550001", title: "VP X", company: "Acme", pay: "$200K+", location: "Remote", closed: false }];
    const page = {
      url: vi.fn().mockReturnValue("https://www.theladders.com/jobs/matches"),
      goto: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValueOnce(cards).mockResolvedValueOnce([]),
    };
    withBrowserSessionMock.mockImplementation(async (opts: { allowedOrigins: string[] }, fn: (p: unknown) => Promise<unknown>) => {
      expect(opts.allowedOrigins).toEqual(["theladders.com"]);
      return fn(page);
    });
    const gigs = await laddersSource.fetch({ ...cfg, settings: { ...cfg.settings, descriptionDetails: 0 } }, {} as never);
    expect(gigs).toHaveLength(1);
    expect(gigs[0]).toMatchObject({ externalId: "5550001", rate: { unit: "year", min: 200_000 }, remote: true });
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it("throws on zero cards instead of returning a silent empty scan", async () => {
    const page = { url: () => "https://www.theladders.com/jobs/matches", goto: vi.fn(), evaluate: vi.fn().mockResolvedValue([]) };
    withBrowserSessionMock.mockImplementation(async (_o: unknown, fn: (p: unknown) => Promise<unknown>) => fn(page));
    await expect(laddersSource.fetch(cfg, {} as never)).rejects.toThrow(/found 0 job cards/);
  });

  it("refuses to run with no session configured", async () => {
    await expect(laddersSource.fetch({ id: "ladders", enabled: true } as SourceConfig, {} as never)).rejects.toThrow(/sessionStatePath/);
  });
});

describe("Ladders alert emails", () => {
  it("parses a new-match alert, unwrapping click-tracking links and skipping upsells", () => {
    const html = fixture("ladders-email-new-match.html");
    expect(isLaddersAlertEmail(html)).toBe(true);
    const gigs = parseLaddersAlertEmail(html, "gmail-digest");
    expect(gigs.map(({ raw: _raw, ...g }) => g)).toEqual([
      {
        sourceId: "gmail-digest", externalId: "https://www.theladders.com/job/director-platform-initech-remote_7770001",
        url: "https://www.theladders.com/job/director-platform-initech-remote_7770001",
        title: "Director of Platform Engineering", company: "Initech Systems",
        rate: { unit: "year", min: 190_000, max: 230_000 }, remote: true,
      },
      {
        sourceId: "gmail-digest", externalId: "https://www.theladders.com/job/interim-cio-umbrella-boston-ma_7770002",
        url: "https://www.theladders.com/job/interim-cio-umbrella-boston-ma_7770002",
        title: "Interim CIO", company: "Umbrella Health", rate: { unit: "hour", min: 175 },
      },
    ]);
    expect(gigs[0]!.raw).toEqual({ ladders: { jobId: "7770001", emailKind: "new-match" } });
  });

  it("gives every listing in a company-is-hiring alert the employer from the heading", () => {
    const gigs = parseLaddersAlertEmail(fixture("ladders-email-company-hiring.html"), "gmail-digest");
    expect(gigs.map((g) => [g.title, g.company, g.rate, g.remote])).toEqual([
      ["SVP, Product", "Hooli Dynamics", { unit: "year", min: 250_000, max: 300_000 }, undefined],
      ["Chief of Staff", "Hooli Dynamics", undefined, true],
    ]);
  });

  it("uses a pay-band digest's band as the floor only where the listing shows no pay, and reads the closed state", () => {
    const gigs = parseLaddersAlertEmail(fixture("ladders-email-pay-band.html"), "gmail-digest");
    expect(gigs.map((g) => [g.title, g.company, g.rate, g.closed])).toEqual([
      ["VP of Sales", "Vandelay Industries", { unit: "year", min: 200_000 }, undefined],
      ["Chief Financial Officer", "Stark Ventures", { unit: "year", min: 280_000, max: 320_000 }, true],
    ]);
  });

  it("is not a Ladders email when no Ladders job link is present", () => {
    expect(isLaddersAlertEmail('<a href="https://www.theladders.com/services/resume-review">30% off</a>')).toBe(false);
  });
});

describe("Ladders job pages (PANT-3143)", () => {
  const JOB_URL = "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001";
  const cardGig = () => parseLaddersPage(fixture("ladders-matches.html"))[0]!;

  it("reads the description and the employer's own application link, never the Premium 'apply' offer", () => {
    const page = parseLaddersJobPage(fixture("ladders-job-description.html"), JOB_URL);
    expect(page.kind).toBe("posting");
    expect(page.description).toBe([
      "Acme Widgets Co is looking for a VP of Engineering to lead three product teams.",
      "- Own the platform roadmap and hiring plan",
      "- Report to the CTO",
      "Remote within the US.",
    ].join("\n"));
    expect(page.applyUrl).toBe("https://boards.greenhouse.io/acmewidgets/jobs/4012345?gh_src=ladders");
  });

  it("stores a listing with a description as a full listing whose apply target is the employer ATS", () => {
    const [gig] = mergeLaddersJobPages([cardGig()], new Map([["5550001", parseLaddersJobPage(fixture("ladders-job-description.html"), JOB_URL)]]), new Map());
    expect(gig!.description).toMatch(/^Acme Widgets Co is looking for a VP of Engineering/);
    expect(gig!.applyUrl).toBe("https://boards.greenhouse.io/acmewidgets/jobs/4012345?gh_src=ladders");
    expect(gig!.paywalled).toBeUndefined();
    expect(gig!.url).toBe(JOB_URL);
    expect(applyTargetUrl(gig!)).toBe("https://boards.greenhouse.io/acmewidgets/jobs/4012345?gh_src=ladders");
    expect((gig!.raw as { ladders: unknown }).ladders).toEqual({ description: "page", page: "posting" });
  });

  it("marks a listing whose page and card show no description title-only, with no application link", () => {
    const page = parseLaddersJobPage(fixture("ladders-job-no-description.html"), "https://www.theladders.com/job/fractional-cto-northwind-labs-new-york-ny_5550002");
    expect(page).toEqual({ kind: "posting" });
    const card = parseLaddersPage(fixture("ladders-matches.html"))[1]!;
    expect((card.raw as { ladders: unknown }).ladders).toEqual({ description: "title-only" });
    const [gig] = mergeLaddersJobPages([card], new Map([["5550002", page]]), new Map());
    expect(gig!.description).toBeUndefined();
    expect(gig!.applyUrl).toBeUndefined();
    expect((gig!.raw as { ladders: unknown }).ladders).toEqual({ description: "title-only", page: "posting" });
  });

  it("treats a job URL that redirects to an upgrade page as paywalled, never as the application route", () => {
    const redirected = parseLaddersJobPage(fixture("ladders-job-upsell.html"), "https://www.theladders.com/premium/upgrade?returnTo=%2Fjob%2F5550001");
    expect(redirected).toEqual({ kind: "upsell" });
    // The same offer served at the job URL itself reads as an upsell from its headings.
    expect(parseLaddersJobPage(fixture("ladders-job-upsell.html"), JOB_URL)).toEqual({ kind: "upsell" });

    const [gig] = mergeLaddersJobPages([cardGig()], new Map([["5550001", redirected]]), new Map());
    expect(gig!.paywalled).toBe(true);
    expect(gig!.applyUrl).toBeUndefined();
    expect(gig!.url).toBe(JOB_URL);
    expect(gig!.description).toBeUndefined();
    expect((gig!.raw as { ladders: unknown }).ladders).toEqual({ description: "title-only", page: "upsell" });
    // gigradar never applies through the upgrade page.
    expect(checkNotPaywalled(gig!)).toBe(false);
  });

  it("keeps a card's own description when the feed shows one", () => {
    const [gig] = parseLaddersPage(`<ul><li class="job-card"><a href="/job/coo-x_5550010"><h3>Interim COO</h3></a>
      <div class="job-card-description">Lead operations for a 40-person logistics company through its next funding round.</div></li></ul>`);
    expect(gig!.description).toBe("Lead operations for a 40-person logistics company through its next funding round.");
    expect((gig!.raw as { ladders: unknown }).ladders).toEqual({ description: "card" });
  });

  it("carries a page read on an earlier scan forward instead of reading it again", () => {
    const stored = {
      ...cardGig(), status: "new", description: "Stored page description, long enough to be the listing text and not a teaser.",
      applyUrl: "https://boards.greenhouse.io/acmewidgets/jobs/4012345", raw: { ladders: { description: "page", page: "posting" } },
    } as unknown as StoredGig;
    const [gig] = mergeLaddersJobPages([cardGig()], new Map(), new Map([["5550001", stored]]));
    expect(gig).toMatchObject({ description: stored.description, applyUrl: stored.applyUrl });
    expect((gig!.raw as { ladders: unknown }).ladders).toEqual({ description: "page", page: "posting" });
  });

  it("reads job pages in the session during a scan, within the budget, and skips pages already read", async () => {
    const cards = [
      { href: "/job/vp-engineering-acme-widgets-remote_5550001", title: "VP of Engineering", company: "Acme", pay: null, location: null, closed: false },
      { href: "/job/cto-x_5550004", title: "CTO", company: "X", pay: null, location: null, closed: false },
      { href: "/job/cfo-y_5550005", title: "CFO", company: "Y", pay: null, location: null, closed: false },
    ];
    listGigsMock.mockReturnValue([{ externalId: "5550005", status: "new", raw: { ladders: { description: "title-only", page: "upsell" } } }]);
    let current = "https://www.theladders.com/jobs/matches";
    const htmlFor: Record<string, [string, string]> = {
      "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001": [JOB_URL, fixture("ladders-job-description.html")],
      "https://www.theladders.com/job/cto-x_5550004": ["https://www.theladders.com/premium/upgrade", fixture("ladders-job-upsell.html")],
    };
    const page = {
      url: vi.fn(() => current),
      goto: vi.fn(async (url: string) => { current = htmlFor[url]?.[0] ?? url; }),
      content: vi.fn(async () => Object.values(htmlFor).find(([landed]) => landed === current)?.[1] ?? ""),
      evaluate: vi.fn().mockResolvedValueOnce(cards).mockResolvedValueOnce([]),
    };
    withBrowserSessionMock.mockImplementation(async (_o: unknown, fn: (p: unknown) => Promise<unknown>) => fn(page));
    const gigs = await laddersSource.fetch(cfg(), {} as never);
    expect(page.goto.mock.calls.map(([url]) => url)).toEqual([
      "https://www.theladders.com/jobs/search-jobs",
      "https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001",
      "https://www.theladders.com/job/cto-x_5550004",
    ]);
    const byId = new Map(gigs.map((g) => [g.externalId, g]));
    expect(byId.get("5550001")).toMatchObject({ applyUrl: "https://boards.greenhouse.io/acmewidgets/jobs/4012345?gh_src=ladders" });
    expect(byId.get("5550001")!.description).toBeTruthy();
    expect(byId.get("5550004")).toMatchObject({ paywalled: true });
    expect(byId.get("5550004")!.applyUrl).toBeUndefined();
    expect(byId.get("5550005")).toMatchObject({ paywalled: true });
  });

  function cfg(): SourceConfig {
    return { id: "ladders", enabled: true, settings: { sessionStatePath: "/sessions/ladders.json" } } as SourceConfig;
  }
});
