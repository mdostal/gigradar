import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, SourceConfig } from "../../types.js";
import { axialSearchSource, parseDetailCompany, UNDISCLOSED_CLIENT } from "../axialsearch.js";
import { PartialSourceFetchError } from "../source.js";
import { runRadar } from "../../apply/runner.js";
import { openIsolatedDb } from "../../store/db.js";
import { closeDb, listGigs, recordScan } from "../../store/index.js";

// A recorded, sanitized fixture of real axialsearch.com/jobs responses,
// captured live while building this adapter (owner's own direction,
// 2026-09-08: "add axial search to the job board, this seems another
// solid fractional finder"). 3 real job cards (verbatim markup and real
// values — title, location, salary, and posted-date text), pulled from a
// live fetch of the real /jobs page and page 6 of a real 56-listing
// board, chosen to cover every branch this adapter parses: a full-time
// annual-salary listing posted "Today", a fractional hourly listing
// posted "N days ago", and a full-time listing posted "30+ days ago".
// Checked for PII before saving: generic public job-board listing text
// (title/location/salary/date), nothing needed scrubbing. Zero network
// calls happen anywhere in this file.
const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const page1Html = fs.readFileSync(path.join(fixturesDir, "axialsearch-jobs-page1.html"), "utf8");
const EMPTY_PAGE_HTML = "<!doctype html><html><head><title>AI Transformation Jobs | Axial Search</title></head><body></body></html>";

function htmlResponse(body: string, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    text: async () => body,
  } as unknown as Response;
}

const cfg: SourceConfig = { id: "axialsearch", enabled: true };
const profile = { name: "t", roles: [], skills: [], timezone: "UTC" };

describe("axialSearchSource", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:00:00.000Z"));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("normalizes real Axial Search listings into Gig[] with real per-listing urls, stopping pagination at the first empty page", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u === "https://axialsearch.com/jobs") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=2") return htmlResponse(EMPTY_PAGE_HTML);
      throw new Error(`unexpected url in test: ${u}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const gigs = await axialSearchSource.fetch(cfg, profile);

    expect(gigs).toHaveLength(3);
    // Fetched page 1 with no query string, then page 2 (which came back
    // empty), then stopped — never a page 3.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://axialsearch.com/jobs");
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://axialsearch.com/jobs?page=2");

    const fullTimeToday = gigs.find((g) => g.externalId === "director-ai-strategy-united-states-1");
    expect(fullTimeToday).toMatchObject({
      sourceId: "axialsearch",
      externalId: "director-ai-strategy-united-states-1",
      title: "Director, AI Strategy",
      url: "https://axialsearch.com/jobs/director-ai-strategy-united-states-1",
      rate: { min: 210000, max: 380000, unit: "year" },
      employmentType: "full-time",
      postedAt: "2026-09-08", // "Today" against the frozen system time above
    });
    // The card names no employer and the listing was never stored, so no
    // detail page is read: the gig says so explicitly (#533).
    expect(fullTimeToday?.company).toBe(UNDISCLOSED_CLIENT);
    expect(gigs.every((g) => g.company === UNDISCLOSED_CLIENT)).toBe(true);
    // Never the /jobs listing page itself — always the specific job's own permalink.
    expect(fullTimeToday?.url).not.toBe("https://axialsearch.com/jobs");

    const fractionalHourly = gigs.find((g) => g.externalId === "fractional-head-of-ai-united-states-2");
    expect(fractionalHourly).toMatchObject({
      title: "Fractional Head of AI",
      rate: { min: 140, max: 590, unit: "hour" },
      employmentType: "fractional",
      postedAt: "2026-08-31", // 8 days before the frozen system time above
    });

    const thirtyPlus = gigs.find((g) => g.externalId === "director-product-austin-175");
    expect(thirtyPlus).toMatchObject({
      title: "Director, Product",
      rate: { min: 240000, max: 390000, unit: "year" },
      employmentType: "full-time",
      // "30+ days ago" is treated as exactly 30 days — a safe lower bound,
      // never guessed higher. Frozen system time is 2026-09-08.
      postedAt: "2026-08-09",
    });
  });

  it("carries the raw parsed item (including location, which has no dedicated Gig field) for debugging", async () => {
    global.fetch = vi.fn(async () => htmlResponse(page1Html)) as unknown as typeof fetch;
    const gigs = await axialSearchSource.fetch(cfg, profile);
    const gig = gigs.find((g) => g.externalId === "director-product-austin-175");
    expect(gig?.raw).toMatchObject({ location: "Austin, TX" });
  });

  it("returns an empty array when the real jobs page genuinely has zero listings, without throwing", async () => {
    global.fetch = vi.fn(async () => htmlResponse(EMPTY_PAGE_HTML)) as unknown as typeof fetch;
    const gigs = await axialSearchSource.fetch(cfg, profile);
    expect(gigs).toEqual([]);
  });

  it("throws when the response isn't recognizably Axial's own jobs page (interstitial/error page)", async () => {
    global.fetch = vi.fn(async () => htmlResponse("<html><body>Service Unavailable</body></html>")) as unknown as typeof fetch;
    await expect(axialSearchSource.fetch(cfg, profile)).rejects.toThrow(/unexpected response shape/);
  });

  it("throws on a non-ok HTTP response rather than silently returning []", async () => {
    global.fetch = vi.fn(async () => htmlResponse("", false, 503)) as unknown as typeof fetch;
    await expect(axialSearchSource.fetch(cfg, profile)).rejects.toThrow(/HTTP 503/);
  });

  it("throws when real card markers are present but none can be parsed (markup drift), rather than silently returning []", async () => {
    const brokenHtml =
      '<!doctype html><html><head><title>AI Transformation Jobs | Axial Search</title></head><body><a class="jr" href="/jobs/some-slug"><div>no title or salary markup here</div></a></body></html>';
    global.fetch = vi.fn(async () => htmlResponse(brokenHtml)) as unknown as typeof fetch;
    await expect(axialSearchSource.fetch(cfg, profile)).rejects.toThrow(/could not parse any of them/);
  });

  it("dedupes by externalId across pages", async () => {
    // Same real card appearing twice (defensive — live pagination showed
    // zero real overlap, but this adapter dedupes anyway, matching this
    // project's other adapters' own convention).
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u === "https://axialsearch.com/jobs") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=2") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=3") return htmlResponse(EMPTY_PAGE_HTML);
      throw new Error(`unexpected url in test: ${u}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const gigs = await axialSearchSource.fetch(cfg, profile);
    expect(gigs).toHaveLength(3); // not 6 — the duplicate page's items collapsed
  });

  it("leaves rate/employmentType unset for a salary-text shape it doesn't recognize, rather than guessing", async () => {
    const html =
      '<!doctype html><html><head><title>AI Transformation Jobs | Axial Search</title></head><body><a class="jr" href="/jobs/some-slug"><h3 class="jr-title">Some Role</h3><p class="jr-loc-wide">Remote</p><div class="jr-salary">Competitive</div><div class="jr-posted">Today</div></a></body></html>';
    global.fetch = vi.fn(async () => htmlResponse(html)) as unknown as typeof fetch;
    const gigs = await axialSearchSource.fetch(cfg, profile);
    expect(gigs).toHaveLength(1);
    expect(gigs[0]?.rate).toBeUndefined();
    expect(gigs[0]?.employmentType).toBeUndefined();
  });

  it("accepts the paginated page-2 title ('AI Transformation Jobs — Page 2 | Axial Search') and collects gigs across pages", async () => {
    const page2Html =
      '<!doctype html><html><head><title>AI Transformation Jobs — Page 2 | Axial Search</title></head><body>' +
      '<a class="jr" href="/jobs/vp-ai-engineering-remote-99"><h3 class="jr-title">VP, AI Engineering</h3><p class="jr-loc-wide">United States</p><div class="jr-salary">$250k – $400k</div><div class="jr-posted">Today</div></a>' +
      "</body></html>";
    const page3EmptyHtml =
      "<!doctype html><html><head><title>AI Transformation Jobs — Page 3 | Axial Search</title></head><body></body></html>";

    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u === "https://axialsearch.com/jobs") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=2") return htmlResponse(page2Html);
      if (u === "https://axialsearch.com/jobs?page=3") return htmlResponse(page3EmptyHtml);
      throw new Error(`unexpected url in test: ${u}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const gigs = await axialSearchSource.fetch(cfg, profile);
    expect(gigs).toHaveLength(4);
    expect(gigs.map((g) => g.externalId)).toContain("vp-ai-engineering-remote-99");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("still rejects a real interstitial or error page that carries Axial Search in the title", async () => {
    const cloudflareInterstitial =
      "<!doctype html><html><head><title>Just a moment...</title></head><body>Checking your browser before accessing axialsearch.com.</body></html>";
    global.fetch = vi.fn(async () => htmlResponse(cloudflareInterstitial)) as unknown as typeof fetch;
    await expect(axialSearchSource.fetch(cfg, profile)).rejects.toThrow(/unexpected response shape/);

    const axialErrorPage =
      "<!doctype html><html><head><title>404 Not Found | Axial Search</title></head><body>Page not found</body></html>";
    global.fetch = vi.fn(async () => htmlResponse(axialErrorPage)) as unknown as typeof fetch;
    await expect(axialSearchSource.fetch(cfg, profile)).rejects.toThrow(/unexpected response shape/);
  });

  it("keeps page-1 gigs and reports the source as incomplete when page 2 fails", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u === "https://axialsearch.com/jobs") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=2") return htmlResponse("", false, 503);
      throw new Error(`unexpected url in test: ${u}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    // Adapter-level: throws PartialSourceFetchError carrying the 3 gigs already read from page 1.
    let caught: unknown;
    try {
      await axialSearchSource.fetch(cfg, profile);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PartialSourceFetchError);
    const partial = caught as PartialSourceFetchError;
    expect(partial.message).toMatch(/HTTP 503/);
    expect(partial.gigs).toHaveLength(3);
    expect(partial.gigs.map((g) => g.externalId)).toContain("director-ai-strategy-united-states-1");

    // Runner-level: persists page-1 gigs, does not delist previously-seen page-2 gigs,
    // and reports axialsearch in errors[] (which feeds incompleteSourceIds).
    const db = openIsolatedDb();
    recordScan(
      [
        {
          sourceId: "axialsearch",
          isFullScan: true,
          gigs: [
            {
              sourceId: "axialsearch",
              externalId: "existing-page2-gig",
              title: "Existing Page 2 Role",
              url: "https://axialsearch.com/jobs/existing-page2-gig",
            },
          ],
        },
      ],
      { db },
    );

    const radarConfig: Config = {
      profile,
      groups: [],
      sources: [{ id: "axialsearch", enabled: true }],
    };

    const run = await runRadar(radarConfig, { db });
    expect(run.errors).toHaveLength(1);
    expect(run.errors[0]).toMatchObject({ sourceId: "axialsearch" });
    expect(run.errors[0]?.message).toMatch(/HTTP 503/);
    expect(run.results).toHaveLength(3);

    const stored = listGigs({ sourceId: "axialsearch" }, { db });
    expect(stored.map((g) => g.externalId)).toEqual(
      expect.arrayContaining(["director-ai-strategy-united-states-1", "fractional-head-of-ai-united-states-2", "director-product-austin-175", "existing-page2-gig"]),
    );
    // Previously seen page-2 gig must NOT be marked expired/delisted by a partial scan.
    const existing = stored.find((g) => g.externalId === "existing-page2-gig");
    expect(existing?.status).not.toBe("expired");
    db.close();
  });
});

function detailHtml(hiringOrganization: unknown): string {
  const ld = { "@context": "https://schema.org", "@type": "JobPosting", title: "Director, AI Strategy", hiringOrganization };
  // The real detail page also carries Axial's own Organization block first.
  const org = { "@context": "https://schema.org", "@type": "Organization", name: "Axial Search" };
  return `<html><head><script type="application/ld+json">${JSON.stringify(org)}</script><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body></body></html>`;
}

describe("parseDetailCompany", () => {
  it("reads the employer a JobPosting names", () => {
    expect(parseDetailCompany(detailHtml({ "@type": "Organization", name: "Example Health &amp; Co" }))).toBe("Example Health & Co");
  });

  it("returns undefined when the hiring organization is Axial Search itself (every live listing today)", () => {
    expect(parseDetailCompany(detailHtml({ "@type": "Organization", name: "Axial Search", sameAs: "https://axialsearch.com" }))).toBeUndefined();
  });

  it("returns undefined for a page with no JobPosting block or unreadable JSON", () => {
    expect(parseDetailCompany("<html></html>")).toBeUndefined();
    expect(parseDetailCompany('<script type="application/ld+json">{not json</script>')).toBeUndefined();
  });
});

describe("axialSearchSource: company (#533)", () => {
  const originalFetch = global.fetch;
  let tmpDir: string;
  const listingUrl = "https://axialsearch.com/jobs/director-ai-strategy-united-states-1";
  const otherUrl = "https://axialsearch.com/jobs/fractional-head-of-ai-united-states-2";

  beforeEach(() => {
    closeDb();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-axialsearch-company-test-"));
    vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
    closeDb();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seed(externalIds: string[]): void {
    recordScan([
      {
        sourceId: "axialsearch",
        gigs: externalIds.map((externalId) => ({
          sourceId: "axialsearch",
          externalId,
          title: "Seeded",
          url: `https://axialsearch.com/jobs/${externalId}`,
        })),
      },
    ]);
  }

  it("stores the employer a stored listing's detail page names, and says undisclosed for one that names none", async () => {
    seed(["director-ai-strategy-united-states-1", "fractional-head-of-ai-united-states-2"]);
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u === "https://axialsearch.com/jobs") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=2") return htmlResponse(EMPTY_PAGE_HTML);
      if (u === listingUrl) return htmlResponse(detailHtml({ "@type": "Organization", name: "Example Health" }));
      if (u === otherUrl) return htmlResponse(detailHtml({ "@type": "Organization", name: "Axial Search" }));
      throw new Error(`unexpected url in test: ${u}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const gigs = await axialSearchSource.fetch(cfg, profile);
    const byId = new Map(gigs.map((g) => [g.externalId, g]));
    expect(byId.get("director-ai-strategy-united-states-1")?.company).toBe("Example Health");
    expect(byId.get("fractional-head-of-ai-united-states-2")?.company).toBe(UNDISCLOSED_CLIENT);
    // Never stored before, so no detail page read for it this scan.
    expect(byId.get("director-product-austin-175")?.company).toBe(UNDISCLOSED_CLIENT);
    expect(gigs.every((g) => typeof g.company === "string" && g.company.length > 0)).toBe(true);
    const fetched = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(fetched).toContain(listingUrl);
    expect(fetched).toContain(otherUrl);
    expect(fetched).not.toContain("https://axialsearch.com/jobs/director-product-austin-175");

    // Next scan: the stored employer is carried forward without another
    // detail read, and the page that named no employer is not read again.
    recordScan([{ sourceId: "axialsearch", gigs }]);
    fetchMock.mockClear();
    const again = await axialSearchSource.fetch(cfg, profile);
    expect(again.find((g) => g.externalId === "director-ai-strategy-united-states-1")?.company).toBe("Example Health");
    const fetchedAgain = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(fetchedAgain).not.toContain(listingUrl);
    expect(fetchedAgain).not.toContain(otherUrl);
  });

  it("falls back to undisclosed when a detail page fails to load", async () => {
    seed(["director-ai-strategy-united-states-1"]);
    global.fetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u === "https://axialsearch.com/jobs") return htmlResponse(page1Html);
      if (u === "https://axialsearch.com/jobs?page=2") return htmlResponse(EMPTY_PAGE_HTML);
      return htmlResponse("", false, 503);
    }) as unknown as typeof fetch;

    const gigs = await axialSearchSource.fetch(cfg, profile);
    expect(gigs.find((g) => g.externalId === "director-ai-strategy-united-states-1")?.company).toBe(UNDISCLOSED_CLIENT);
  });
});
