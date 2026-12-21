// Tests for the aggregator match boards (PANT-1961): TalentHop and
// Jobgether matches pages, the board's own score, the employer ATS link,
// the per-board setup check, and that a board gig merges with the same ATS
// job from another source and is queued at the ATS URL. Every fixture is
// invented and anonymised; withBrowserSession is mocked, so no browser
// launches and no network is touched.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config, Gig } from "../../types.js";
import { applyTargetUrl, resolveJobUrl } from "../../apply/job-url.js";
import { enqueueGigForApply } from "../../apply/apply-loop.js";
import { listIssues } from "../../notify/issues.js";
import { boardListingId } from "../../store/listing-identity.js";
import { getGig, listGigs, recordScan } from "../../store/index.js";
import { listBoardGigs, resolveGigKey } from "../../store/gigs.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";

const withBrowserSessionMock = vi.fn();
vi.mock("../../auth/browser-session.js", () => ({
  withBrowserSession: (...args: unknown[]) => withBrowserSessionMock(...args),
}));
// raiseIssue() also fires a desktop notification; a test run must not.
vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { jobgether, jobgetherSource } from "../jobgether.js";
import { talenthop } from "../talenthop.js";
import { parseBoardMatchScore, employerApplyUrl } from "../match-board.js";
import { checkBoardScores, checkMatchBoardSetup, expectedBoardPreferences, formatBoardSetupReport } from "../match-board-setup.js";
import { MATCH_BOARDS, runBoardSetupCheck } from "../match-board-check.js";
import { getSource } from "../source.js";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), "utf8");

afterEach(() => withBrowserSessionMock.mockReset());

const GREENHOUSE = "https://boards.greenhouse.io/northwind/jobs/4012345";
const LEVER = "https://jobs.lever.co/globex/3f2a9c1e-1b2d-4c5e-9f00-112233445566";
const ASHBY = "https://jobs.ashbyhq.com/acme-widgets/0d4e5f6a-7b8c-4d9e-a0b1-c2d3e4f5a6b7";
const atsUrl = (url: string) => resolveJobUrl(url)!.ats!.url;

/** Invented config: two executive roles, remote only, an hourly and a salaried line of work. */
const CONFIG: Pick<Config, "sources"> & Partial<Config> = {
  profile: { name: "Alex Rivera", roles: ["Fractional CTO", "VP Engineering"] },
  applyProfile: { resumes: [{ id: "r1", label: "Leadership", path: "/nonexistent/alex-rivera.pdf" }] },
  sources: [{ id: "jobgether", enabled: true }, { id: "talenthop", enabled: true }],
  groups: [{
    id: "exec",
    label: "Exec",
    needs: {
      engagementProfiles: [
        { id: "fractional", label: "Fractional/contract", types: ["fractional", "contract"], minRate: 150, rateUnit: "hour" },
        { id: "full-time", label: "Full-time", types: ["full-time"], minRate: 200_000, rateUnit: "year" },
      ],
      freshStageOnly: false,
      remoteOnly: true,
    },
  }],
} as unknown as Pick<Config, "sources"> & Partial<Config>;

describe("match board sources", () => {
  it("registers TalentHop and Jobgether as browser-session, incremental sources", () => {
    expect(MATCH_BOARDS.map((b) => b.spec.id)).toEqual(["talenthop", "jobgether"]);
    expect(getSource("jobgether")).toBe(jobgetherSource);
    expect(getSource("talenthop")).toMatchObject({ auth: "browser-session", incremental: true, applicationFormat: "form-fields" });
  });

  it("keys board listing URLs by the board's own id, and never reads menu routes as listings", () => {
    expect(boardListingId("https://jobgether.com/offer/66f0a1b2c3-vp-of-engineering")).toBe("jobgether:66f0a1b2c3");
    expect(boardListingId("https://jobgether.com/offer/66F0A1B2C3/apply?redirect=x")).toBe("jobgether:66f0a1b2c3");
    expect(boardListingId("https://talenthop.com/jobs/th-48213")).toBe("talenthop:th-48213");
    expect(boardListingId("https://talenthop.com/jobs/saved")).toBeUndefined();
    expect(boardListingId("https://jobgether.com/offer/remote")).toBeUndefined();
  });

  it("parses the shown match score as 0-100", () => {
    expect(parseBoardMatchScore("92%")).toBe(92);
    expect(parseBoardMatchScore("92% match")).toBe(92);
    expect(parseBoardMatchScore("Match 4.5/5")).toBe(90);
    expect(parseBoardMatchScore("0.87")).toBe(87);
    expect(parseBoardMatchScore("87")).toBe(87);
    expect(parseBoardMatchScore("Great fit")).toBeUndefined();
    expect(parseBoardMatchScore("140%")).toBeUndefined();
    expect(parseBoardMatchScore(null)).toBeUndefined();
  });

  it("unwraps a board redirect to the employer ATS URL and keeps an opaque one", () => {
    expect(employerApplyUrl(`https://jobgether.com/offer/66f0a1b2c3/apply?redirect=${encodeURIComponent(GREENHOUSE)}`)).toBe(atsUrl(GREENHOUSE));
    expect(employerApplyUrl(`https://talenthop.com/r?dest=${encodeURIComponent(LEVER)}`)).toBe(atsUrl(LEVER));
    expect(employerApplyUrl("https://careers.example.org/jobs/1")).toBe("https://careers.example.org/jobs/1");
    expect(employerApplyUrl("javascript:alert(1)")).toBeUndefined();
  });
});

describe("Jobgether matches page", () => {
  it("turns a saved matches page into gigs with the board's score and the employer ATS link", () => {
    const gigs = jobgether.parseMatchesPage(fixture("jobgether-matches.html"));
    expect(gigs.map((g) => ({ ...g, raw: undefined }))).toEqual([
      {
        sourceId: "jobgether", externalId: "66f0a1b2c3", title: "VP of Engineering",
        url: "https://jobgether.com/offer/66f0a1b2c3-vp-of-engineering", company: "Northwind Robotics",
        rate: { unit: "year", min: 180_000, max: 220_000 }, remote: true, boardMatchScore: 92,
        applyUrl: atsUrl(GREENHOUSE), raw: undefined,
      },
      {
        sourceId: "jobgether", externalId: "77a1b2c3d4", title: "Staff Platform Engineer",
        url: "https://jobgether.com/offer/77a1b2c3d4-staff-platform-engineer", company: "Globex Analytics",
        boardMatchScore: 78, applyUrl: atsUrl(LEVER), raw: undefined,
      },
      {
        sourceId: "jobgether", externalId: "88b2c3d4e5", title: "Head of Data",
        url: "https://jobgether.com/offer/88b2c3d4e5-head-of-data", company: "Initech Data",
        boardMatchScore: 64,
        // The redirect's target is no known ATS: the board's out-link is kept.
        applyUrl: "https://jobgether.com/offer/88b2c3d4e5/apply?redirect=https%3A%2F%2Fcareers.example.org%2Fjobs%2Fhead-of-data",
        closed: true, raw: undefined,
      },
      {
        sourceId: "jobgether", externalId: "99c3d4e5f6", title: "Fractional CTO",
        url: "https://jobgether.com/offer/99c3d4e5f6-fractional-cto", company: "Acme Widgets Co",
        rate: { unit: "hour", min: 150, max: 200 }, remote: true, applyUrl: atsUrl(ASHBY), raw: undefined,
      },
    ]);
  });

  it("reads the live page through the browser session and refuses to run unconfigured", async () => {
    await expect(jobgetherSource.fetch({ id: "jobgether", enabled: true }, {} as never)).rejects.toThrow(/settings\.cdpUrl/);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();

    const html = fixture("jobgether-matches.html");
    withBrowserSessionMock.mockImplementation(async (opts: { url: string; allowedOrigins: string[] }) => {
      expect(opts.url).toBe("https://jobgether.com/dashboard/matches");
      expect(opts.allowedOrigins).toContain("jobgether.com");
      return [jobgether.source.pageExtractor!.parse(html)];
    });
    const gigs = await jobgetherSource.fetch({ id: "jobgether", enabled: true, settings: { cdpUrl: "http://127.0.0.1:9222" } }, {} as never);
    expect(gigs.map((g) => g.externalId)).toEqual(["66f0a1b2c3", "77a1b2c3d4", "88b2c3d4e5", "99c3d4e5f6"]);

    withBrowserSessionMock.mockResolvedValue([[]]);
    await expect(jobgetherSource.fetch({ id: "jobgether", enabled: true, settings: { cdpUrl: "http://127.0.0.1:9222" } }, {} as never)).rejects.toThrow(/found 0 job cards/);
  });
});

describe("TalentHop matches page", () => {
  it("reads data-attribute and out-of-five scores and unwraps the /r?dest= out-link", () => {
    const gigs = talenthop.parseMatchesPage(fixture("talenthop-matches.html"));
    expect(gigs.map((g) => ({ ...g, raw: undefined }))).toEqual([
      {
        sourceId: "talenthop", externalId: "th-48213", title: "Fractional CTO", url: "https://www.talenthop.com/jobs/th-48213",
        company: "Contoso Health", rate: { unit: "hour", min: 150, max: 200 }, remote: true, boardMatchScore: 87,
        applyUrl: atsUrl("https://jobs.lever.co/contoso/5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9"), raw: undefined,
      },
      {
        sourceId: "talenthop", externalId: "th-50177", title: "VP Engineering", url: "https://www.talenthop.com/jobs/th-50177",
        company: "Fabrikam Cloud", rate: { unit: "year", min: 240_000, max: 280_000 }, boardMatchScore: 90,
        applyUrl: atsUrl("https://boards.greenhouse.io/fabrikam/jobs/5023456"), raw: undefined,
      },
    ]);
  });
});

describe("board setup check", () => {
  it("derives what the board should hold from the config", () => {
    expect(expectedBoardPreferences(CONFIG)).toEqual({
      roles: ["Fractional CTO", "VP Engineering"],
      payFloor: { amount: 200_000, unit: "year" },
      workModes: ["remote"],
      seniority: ["executive"],
      schedules: ["part-time", "contract", "full-time"],
      locations: [],
    });
    const overridden = expectedBoardPreferences(CONFIG, { id: "jobgether", enabled: true, settings: { expect: { payFloor: { amount: 160, unit: "hour" }, workModes: ["remote", "hybrid"] } } });
    expect(overridden.payFloor).toEqual({ amount: 160, unit: "hour" });
    expect(overridden.workModes).toEqual(["remote", "hybrid"]);
  });

  it("lists every setting to change on a misconfigured board", () => {
    const report = checkMatchBoardSetup({
      sourceId: "jobgether",
      label: "Jobgether",
      preferencesUrl: "https://jobgether.com/dashboard/preferences",
      config: CONFIG,
      preferences: jobgether.parsePreferencesPage(fixture("jobgether-preferences.html")),
    });
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => [f.area, f.setting])).toEqual([
      ["resume", "Resume"],
      ["roles", "Desired job titles"],
      ["pay", "Minimum salary"],
      ["work-mode", "Work mode"],
      ["seniority", "Experience level"],
      ["schedule", "Job type"],
      ["location", "Location"],
    ]);
    const change = Object.fromEntries(report.findings.map((f) => [f.area, f.change]));
    expect(change.resume).toContain("Leadership");
    expect(change.roles).toBe('Add "Fractional CTO", "VP Engineering"; remove "Engineering Manager", "Software Engineer".');
    expect(change.pay).toBe("Set the minimum pay to $200,000/year.");
    expect(change["work-mode"]).toBe('Select only "remote" (clear "hybrid").');
    expect(change.seniority).toBe('Select "executive"; clear "entry".');
    expect(change.schedule).toBe('Select "part-time", "contract"; clear "internship".');
    expect(change.location).toMatch(/Clear the location filter/);
    expect(formatBoardSetupReport(report)).toMatch(/^Jobgether: 7 setting\(s\) to change at https:\/\/jobgether\.com\/dashboard\/preferences:/);
  });

  it("finds nothing to change on a board set up like the config", () => {
    const prefs = talenthop.parsePreferencesPage(fixture("talenthop-preferences.html"));
    expect(prefs.resumeFile).toMatch(/alex-rivera-resume-2026\.pdf$/);
    const report = checkMatchBoardSetup({
      sourceId: "talenthop", label: "TalentHop", config: CONFIG, preferences: prefs,
      matches: talenthop.parseMatchesPage(fixture("talenthop-matches.html")),
    });
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("flags scores that look unconfigured", () => {
    const gig = (title: string, boardMatchScore?: number) => ({ title, ...(boardMatchScore !== undefined && { boardMatchScore }) });
    expect(checkBoardScores([gig("CTO"), gig("VP Eng")])[0]?.problem).toMatch(/none of the 2 matches shows a match score/);
    expect(checkBoardScores([gig("A", 50), gig("B", 50), gig("C", 50)])[0]?.problem).toMatch(/all 3 matches score 50/);
    expect(checkBoardScores([gig("A", 20), gig("B", 35), gig("C", 80)])[0]?.problem).toMatch(/median match score is 35/);
    const entry = checkBoardScores([gig("Junior Developer", 90), gig("Software Engineering Intern", 85), gig("CTO", 70), gig("VP Eng", 75), gig("Head of Eng", 80)]);
    expect(entry.map((f) => f.problem)).toEqual([expect.stringMatching(/2 of 5 matches are entry-level/)]);
    expect(checkBoardScores([gig("CTO", 92), gig("VP", 78), gig("Head", 64)])).toEqual([]);
  });
});

describe("runBoardSetupCheck", () => {
  const temp = useTempDb("match-board-check");

  it("raises one warning listing the settings to change, and resolves it once the board is fixed", async () => {
    const db = temp.db();
    const bad = await runBoardSetupCheck(CONFIG, "jobgether", { preferencesHtml: fixture("jobgether-preferences.html"), matchesHtml: fixture("jobgether-matches.html") }, { db, now: "2026-12-05T09:00:00Z" });
    expect(bad.ok).toBe(false);
    let open = listIssues({ open: true }, { db });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ severity: "warning", source: "board-setup:jobgether", title: "Jobgether setup differs from your config" });
    expect(open[0]!.message).toContain("Minimum salary");

    // The same findings again: still one open issue.
    await runBoardSetupCheck(CONFIG, "jobgether", { preferencesHtml: fixture("jobgether-preferences.html"), matchesHtml: fixture("jobgether-matches.html") }, { db });
    expect(listIssues({ open: true }, { db })).toHaveLength(1);

    // Fixed on the board (the well-set-up page): the issue resolves.
    const good = await runBoardSetupCheck(CONFIG, "jobgether", { preferencesHtml: fixture("talenthop-preferences.html"), matchesHtml: fixture("jobgether-matches.html") }, { db });
    expect(good.ok).toBe(true);
    open = listIssues({ open: true }, { db });
    expect(open).toEqual([]);
    expect(withBrowserSessionMock).not.toHaveBeenCalled();
  });

  it("scores the board's stored gigs when no matches page is given, and rejects an unknown board", async () => {
    const db = temp.db();
    recordScan([{ sourceId: "jobgether", gigs: jobgether.parseMatchesPage(fixture("jobgether-matches.html")), isFullScan: false }], { db });
    const report = await runBoardSetupCheck(CONFIG, "jobgether", { skipPreferences: true }, { db, raise: false });
    expect(report.ok).toBe(true);
    expect(listIssues({ open: true }, { db })).toEqual([]);
    await expect(runBoardSetupCheck(CONFIG, "linkedin", { skipPreferences: true }, { db })).rejects.toThrow(/not a board with its own matching/);
  });

  it("counts the board's listings merged into another source's gig when scoring stored gigs", async () => {
    const db = temp.db();
    const direct: Gig = { sourceId: "builtin", externalId: "gh-4012345", title: "VP of Engineering", company: "Northwind Robotics", url: GREENHOUSE };
    recordScan([{ sourceId: "builtin", gigs: [direct], isFullScan: false }], { db });
    const [vp, , , cto] = jobgether.parseMatchesPage(fixture("jobgether-matches.html"));
    expect(cto!.boardMatchScore).toBeUndefined();
    recordScan([{ sourceId: "jobgether", gigs: [vp!, cto!], isFullScan: false }], { db });
    expect(listBoardGigs("jobgether", { db }).map((g) => g.title).sort()).toEqual([cto!.title, "VP of Engineering"].sort());
    // Only the unscored CTO is stored under jobgether itself; the merged VP's 92 counts.
    const report = await runBoardSetupCheck(CONFIG, "jobgether", { skipPreferences: true }, { db, raise: false });
    expect(report.findings.filter((f) => f.area === "scores")).toEqual([]);
  });
});

describe("a board gig in the store and the apply queue", () => {
  const temp = useTempDb("match-board-store");
  const boardGigs = () => jobgether.parseMatchesPage(fixture("jobgether-matches.html"));

  it("stores the board's score, and merges with the same ATS job from another source", () => {
    const db = temp.db();
    const direct: Gig = { sourceId: "builtin", externalId: "gh-4012345", title: "VP of Engineering", company: "Northwind Robotics", url: GREENHOUSE };
    const key = recordScan([{ sourceId: "builtin", gigs: [direct], isFullScan: false }], { db }).upserted[0]!.key;

    const vp = boardGigs()[0]!;
    expect(recordScan([{ sourceId: "jobgether", gigs: [vp], isFullScan: false }], { db }).upserted).toEqual([{ key, inserted: false }]);
    expect(listGigs({}, { db })).toHaveLength(1);
    expect(resolveGigKey("jobgether:66f0a1b2c3", { db })).toBe(key);
  });

  it("keeps the board's score on a gig another source stored first, labelled with the board, across later scans", () => {
    const db = temp.db();
    const direct: Gig = { sourceId: "builtin", externalId: "gh-4012345", title: "VP of Engineering", company: "Northwind Robotics", url: GREENHOUSE };
    const key = recordScan([{ sourceId: "builtin", gigs: [direct], isFullScan: false }], { db }).upserted[0]!.key;
    recordScan([{ sourceId: "jobgether", gigs: [boardGigs()[0]!], isFullScan: false }], { db });
    expect(getGig(key, { db })).toMatchObject({ sourceId: "builtin", title: "VP of Engineering", boardMatchScore: 92, boardMatchSource: "jobgether" });

    // The primary source's own rescan carries no score and keeps the board's.
    recordScan([{ sourceId: "builtin", gigs: [direct], isFullScan: false }], { db });
    expect(getGig(key, { db })).toMatchObject({ boardMatchScore: 92, boardMatchSource: "jobgether" });
    // The board's next scan updates it.
    recordScan([{ sourceId: "jobgether", gigs: [{ ...boardGigs()[0]!, boardMatchScore: 88 }], isFullScan: false }], { db });
    expect(getGig(key, { db })).toMatchObject({ boardMatchScore: 88, boardMatchSource: "jobgether" });
    expect(listGigs({}, { db })).toHaveLength(1);
  });

  it("labels a board's own gig's score with the board", () => {
    const db = temp.db();
    const key = recordScan([{ sourceId: "jobgether", gigs: [boardGigs()[0]!], isFullScan: false }], { db }).upserted[0]!.key;
    expect(getGig(key, { db })).toMatchObject({ boardMatchScore: 92, boardMatchSource: "jobgether" });
  });

  it("keeps the board's score on the stored gig, apart from gigradar's own fields", () => {
    const db = temp.db();
    const vp = boardGigs()[0]!;
    const key = recordScan([{ sourceId: "jobgether", gigs: [vp], isFullScan: false }], { db }).upserted[0]!.key;
    const stored = getGig(key, { db })!;
    expect(stored.boardMatchScore).toBe(92);
    expect(stored.tier).toBeUndefined();
  });

  it("queues a board gig at the employer ATS URL with that ATS's driver", () => {
    const db = temp.db();
    const vp = boardGigs()[0]!;
    expect(applyTargetUrl(vp)).toBe(atsUrl(GREENHOUSE));
    expect(applyTargetUrl({ url: vp.url })).toBe(vp.url);
    expect(applyTargetUrl({ url: vp.url, applyUrl: "https://careers.example.org/jobs/1" })).toBe(vp.url);

    const key = recordScan([{ sourceId: "jobgether", gigs: [vp], isFullScan: false }], { db }).upserted[0]!.key;
    const { item } = enqueueGigForApply(key, { db, now: "2026-12-05T09:00:00Z" });
    expect(item).toMatchObject({ gigKey: key, platform: "greenhouse", url: atsUrl(GREENHOUSE), company: "Northwind Robotics" });
  });
});
