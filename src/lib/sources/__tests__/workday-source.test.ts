// A Workday career site configured by tenant host and site id (#563). The
// endpoint's payload shape is the live one; the employer and jobs are
// invented. No live network: fetch is stubbed.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SourceConfigSchema } from "../../config/schema.js";
import type { SourceConfig } from "../../types.js";
import { PartialSourceFetchError } from "../source.js";
import { VerificationChallengeError } from "../verification-challenge.js";
import { workdaySettingsProblem } from "../workday-settings.js";
import { normalizeWorkdayRows, workdayBoardFromSettings, workdaySourceFor } from "../workday-source.js";

const FIXTURE = fs.readFileSync(path.join(__dirname, "fixtures", "workday-list-page.html"), "utf8");
const SOURCE: SourceConfig = { id: "harbor-adjunct", enabled: true, kind: "workday", settings: { host: "harborstate.wd5.myworkdayjobs.com", site: "Careers" } };
const PROFILE = { name: "Test", roles: [], skills: [], timezone: "UTC" };

afterEach(() => vi.restoreAllMocks());

const posting = (n: number) => ({
  title: `Adjunct ${n}`, externalPath: `/job/Main-Campus/Adjunct-${n}_JR${n}`, timeType: "Part time", locationsText: "Main Campus", postedOn: "Posted Today",
});

/** Serves `postings` the way Workday does, `limit` at a time, and records each request. */
function serve(postings: unknown[]) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { offset, limit } = JSON.parse(String(init!.body)) as { offset: number; limit: number };
    return Response.json({ total: postings.length, jobPostings: postings.slice(offset, offset + limit), facets: [], userAuthenticated: false });
  });
}

describe("kind workday settings", () => {
  it("names the board by host and site, with the tenant taken from the host", () => {
    expect(workdayBoardFromSettings(SOURCE)).toEqual({
      origin: "https://harborstate.wd5.myworkdayjobs.com", tenant: "harborstate", site: "Careers", searchText: "", appliedFacets: {},
    });
  });

  it("takes the tenant from settings on the shared myworkdaysite.com host", () => {
    const board = workdayBoardFromSettings({ id: "x", settings: { host: "WD5.myworkdaysite.com", site: "Careers", tenant: "harborstate" } });
    expect(board).toMatchObject({ origin: "https://wd5.myworkdaysite.com", tenant: "harborstate", pageBase: "https://wd5.myworkdaysite.com/recruiting/harborstate/Careers" });
  });

  it("keeps the search and filters, including filters the config form saved as JSON text", () => {
    const id = "b".repeat(32);
    expect(workdayBoardFromSettings({ id: "x", settings: { ...SOURCE.settings, searchText: "adjunct", appliedFacets: JSON.stringify({ timeType: [id] }) } }))
      .toMatchObject({ searchText: "adjunct", appliedFacets: { timeType: [id] } });
  });

  it.each([
    [{ site: "Careers" }, "settings.host"],
    [{ host: "harborstate.example.edu", site: "Careers" }, "Workday career host"],
    [{ host: "harborstate.wd5.myworkdayjobs.com" }, "settings.site"],
    [{ host: "harborstate.wd5.myworkdayjobs.com", site: "../x" }, "settings.site"],
    [{ host: "wd5.myworkdaysite.com", site: "Careers" }, "needs settings.tenant"],
  ])("refuses %j in the config schema", (settings, problem) => {
    expect(workdaySettingsProblem(settings)).toContain(problem);
    const parsed = SourceConfigSchema.safeParse({ id: "x", enabled: true, kind: "workday", settings });
    expect(parsed.success).toBe(false);
    expect(() => workdaySourceFor({ id: "x", enabled: true, kind: "workday", settings })).toThrow(problem);
  });

  it("accepts a well-formed entry in the config schema", () => {
    expect(SourceConfigSchema.safeParse(SOURCE).success).toBe(true);
  });
});

describe("kind workday scan", () => {
  it("reads every page of the public job list from the configured tenant and site", async () => {
    const fetch = serve(Array.from({ length: 45 }, (_, i) => posting(i + 1)));
    const { gigs, complete } = await workdaySourceFor(SOURCE).fetchWithCoverage!(SOURCE, PROFILE);
    expect(complete).toBe(true);
    expect(gigs).toHaveLength(45);
    expect(gigs[0]).toMatchObject({
      sourceId: "harbor-adjunct", externalId: "JR1", title: "Adjunct 1",
      url: "https://harborstate.wd5.myworkdayjobs.com/Careers/job/Main-Campus/Adjunct-1_JR1",
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(Array(3).fill("https://harborstate.wd5.myworkdayjobs.com/wday/cxs/harborstate/Careers/jobs"));
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).offset)).toEqual([0, 20, 40]);
  });

  it.each([401, 403, 429])("reports HTTP %i as needing a browser, never as an empty board", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status }));
    const error = await workdaySourceFor(SOURCE).fetch(SOURCE, PROFILE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VerificationChallengeError);
    expect(error).toMatchObject({ sourceId: "harbor-adjunct", url: "https://harborstate.wd5.myworkdayjobs.com/Careers" });
  });

  it("reports a verification page served in place of the list as needing a browser", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<!doctype html><title>Just a moment...</title>", {
      status: 200, headers: { "content-type": "text/html" },
    }));
    await expect(workdaySourceFor(SOURCE).fetch(SOURCE, PROFILE)).rejects.toBeInstanceOf(VerificationChallengeError);
  });

  it("keeps the pages it read when a later page is refused", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => calls++ === 0
      ? Response.json({ total: 30, jobPostings: Array.from({ length: 20 }, (_, i) => posting(i + 1)) })
      : new Response("", { status: 403 }));
    const error = await workdaySourceFor(SOURCE).fetch(SOURCE, PROFILE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialSourceFetchError);
    expect((error as PartialSourceFetchError).gigs).toHaveLength(20);
  });

  it("still fails plainly on a server error, which a browser would not fix", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
    const error = await workdaySourceFor(SOURCE).fetch(SOURCE, PROFILE).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(VerificationChallengeError);
    expect(String(error)).toContain("HTTP 500");
  });
});

describe("kind workday page extractor", () => {
  const extractor = workdaySourceFor(SOURCE).pageExtractor!;

  it("points a browser at the board's list page on its own origin", () => {
    expect(extractor.pageUrls).toEqual(["https://harborstate.wd5.myworkdayjobs.com/Careers"]);
    expect(extractor.allowedOrigins).toEqual(["https://harborstate.wd5.myworkdayjobs.com"]);
    expect(extractor.script).toContain('data-automation-id="jobTitle"');
  });

  it("reads the openings from a saved list page", () => {
    const gigs = extractor.normalize(extractor.parse(FIXTURE));
    expect(gigs).toHaveLength(2);
    expect(gigs[0]).toMatchObject({
      sourceId: "harbor-adjunct", externalId: "JR1042", title: "Adjunct Instructor, Computer Science",
      url: "https://harborstate.wd5.myworkdayjobs.com/Careers/job/Main-Campus/Adjunct-Instructor--Computer-Science_JR1042",
      location: "Main Campus", description: "Part time · Main Campus",
    });
    expect(gigs[0]!.postedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(gigs[1]).toMatchObject({ externalId: "JR1043", remote: true, location: "2 Locations" });
    expect(gigs[1]!.postedAt).toBeUndefined();
  });

  it("accepts the job list JSON a signed-in page loaded, and skips rows that are not openings", () => {
    const board = workdayBoardFromSettings(SOURCE);
    const gigs = normalizeWorkdayRows("harbor-adjunct", board, { total: 3, jobPostings: [posting(1), { title: "No page" }, "junk"] });
    expect(gigs.map((gig) => gig.externalId)).toEqual(["JR1"]);
  });

  it("refuses input that is not a list of rows", () => {
    expect(() => extractor.normalize({ html: "<p>" })).toThrow();
    expect(() => extractor.normalize(Array(5001).fill(posting(1)))).toThrow();
  });
});
