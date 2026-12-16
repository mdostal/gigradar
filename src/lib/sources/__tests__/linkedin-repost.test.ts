// Tests for src/lib/sources/linkedin-repost.ts (PANT-1960). The fixtures are
// invented LinkedIn guest pages for invented Ladders reposts; global.fetch is
// mocked, so no network is touched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile, SourceConfig } from "../../types.js";
import { boardListingId } from "../../store/listing-identity.js";
import { linkedinSource } from "../linkedin.js";
import { enrichLaddersReposts, enrichLinkedInDescriptions, industryHintFrom, isLaddersRepost, parseLinkedInPosting } from "../linkedin-repost.js";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), "utf8");
const response = (body: string, ok = true) => ({ ok, status: ok ? 200 : 500, statusText: ok ? "OK" : "Error", text: async () => body }) as unknown as Response;
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

describe("parseLinkedInPosting", () => {
  it("reads the pay, industry hint and unwrapped Ladders Apply URL of a repost", () => {
    const posting = parseLinkedInPosting(fixture("linkedin-posting-ladders-repost.html"));
    expect(posting.company).toBe("Ladders");
    expect(posting.closed).toBe(false);
    expect(posting.industryHint).toBe("industrial automation");
    expect(boardListingId(posting.applyUrl!)).toBe("ladders:5550001");
  });

  it("reads LinkedIn's closed banner", () => {
    const posting = parseLinkedInPosting(fixture("linkedin-posting-ladders-closed.html"));
    expect(posting.closed).toBe(true);
    expect(posting.industryHint).toBe("Logistics");
    expect(boardListingId(posting.applyUrl!)).toBe("ladders:5550003");
  });

  it("recognises the reposter by company name only", () => {
    expect(isLaddersRepost({ company: "Ladders" })).toBe(true);
    expect(isLaddersRepost({ company: "Ladders, Inc." })).toBe(true);
    expect(isLaddersRepost({ company: "Ladders Construction Supply" })).toBe(false);
    expect(industryHintFrom("We are a leading fintech company hiring.")).toBe("fintech");
    expect(industryHintFrom("Great team.")).toBeUndefined();
  });
});

describe("linkedinSource with Ladders reposts", () => {
  const cfg: SourceConfig = { id: "linkedin", enabled: true };
  const profile: Profile = { name: "t", roles: [], skills: [], timezone: "UTC" };

  it("enriches each Ladders repost from its posting page and leaves other listings alone", async () => {
    const calls: string[] = [];
    global.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/jobPosting/4100000001")) return response(fixture("linkedin-posting-ladders-repost.html"));
      if (url.endsWith("/jobPosting/4100000003")) return response(fixture("linkedin-posting-ladders-closed.html"));
      return response(fixture("linkedin-search-ladders.html"));
    }) as unknown as typeof fetch;

    const gigs = await linkedinSource.fetch(cfg, profile);
    const byId = new Map(gigs.map((g) => [g.externalId, g]));
    expect(calls.filter((u) => u.includes("/jobPosting/")).sort()).toEqual([
      "https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4100000001",
      "https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4100000003",
    ]);

    const repost = byId.get("4100000001")!;
    expect(repost.company).toBeUndefined();
    expect(repost.applyUrl).toBe("https://www.theladders.com/job/vp-engineering-acme-widgets-remote_5550001");
    expect(repost.rate).toEqual({ unit: "year", min: 220_000, max: 260_000 });
    expect(repost.closed).toBeUndefined();
    expect((repost.raw as { ladders: unknown }).ladders).toEqual({ reposter: "Ladders", jobId: "5550001", industryHint: "industrial automation" });

    const closed = byId.get("4100000003")!;
    expect(closed.closed).toBe(true);
    expect(closed.rate).toEqual({ unit: "year", min: 180_000, max: 210_000 });
    expect(closed.applyUrl).toBe("https://www.theladders.com/job/head-of-data-globex-chicago-il_5550003");

    expect(byId.get("4100000002")).toMatchObject({ company: "Example Co" });
    expect(byId.get("4100000002")!.applyUrl).toBeUndefined();
  });

  it("keeps a repost unenriched when its posting page fails to load", async () => {
    const gig = { sourceId: "linkedin", externalId: "4100000001", title: "VP", company: "Ladders", url: "https://www.linkedin.com/jobs/view/4100000001" };
    const failing = vi.fn(async () => response("", false)) as unknown as typeof fetch;
    expect(await enrichLaddersReposts([gig], (g) => g.externalId, failing)).toEqual([gig]);
    const throwing = vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await enrichLaddersReposts([gig], (g) => g.externalId, throwing)).toEqual([gig]);
  });
});

describe("enrichLinkedInDescriptions (PANT-2813)", () => {
  const gig = (externalId: string, description?: string) =>
    ({ sourceId: "linkedin-feed", externalId, title: "Staff Engineer", url: `https://www.linkedin.com/jobs/view/${externalId}/`, ...(description ? { description } : {}) });

  it("reads the full description of a gig that came without one, within the budget", async () => {
    const fetchImpl = vi.fn(async () => response(fixture("linkedin-posting-ladders-closed.html"))) as unknown as typeof fetch;
    const out = await enrichLinkedInDescriptions([gig("101"), gig("202", "Already read."), gig("303")], (g) => g.externalId, 1, fetchImpl);
    expect(vi.mocked(fetchImpl).mock.calls.map(([url]) => String(url))).toEqual(["https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/101"]);
    expect(out[0]).toMatchObject({ externalId: "101", description: expect.stringContaining("Pay $180K - $210K."), closed: true });
    expect(out[1]).toEqual(gig("202", "Already read."));
    expect(out[2]).toEqual(gig("303"));
  });

  it("leaves a gig as it was when its posting page fails to load", async () => {
    const failing = vi.fn(async () => response("", false)) as unknown as typeof fetch;
    expect(await enrichLinkedInDescriptions([gig("101")], (g) => g.externalId, 5, failing)).toEqual([gig("101")]);
    const throwing = vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await enrichLinkedInDescriptions([gig("101")], (g) => g.externalId, 5, throwing)).toEqual([gig("101")]);
  });
});
