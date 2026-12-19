// One application per job across channels (#367). Every company, title,
// id and URL here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importApplications, listApplications, recordApplication } from "../../store/applications.js";
import { closeDb, getDb } from "../../store/db.js";
import { ensureGig } from "../../store/gigs.js";
import { reconcileTrackerRows } from "../../trackers/reconcile.js";
import type { StatusTracker } from "../../trackers/tracker.js";
import { checkPriorApplication, describePriorApplication, PRIOR_APPLICATION_WINDOW_DAYS } from "../application-check.js";
import { findDuplicateApplication } from "../dedupe.js";
import { linkJobUrls } from "../../store/job-links.js";

const NOW = "2026-12-05T12:00:00.000Z";
const daysAgo = (n: number) => new Date(Date.parse(NOW) - n * 86_400_000).toISOString();

const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";
const LINKEDIN = "https://www.linkedin.com/jobs/view/3900000001/";
const REPOST = "https://www.linkedin.com/jobs/view/3900000999/?refId=abc&trackingId=xyz";
const JOBGETHER_OUTLINK = `https://jobgether.com/offer/66f0c0ffee/apply?redirect=${encodeURIComponent(`${ATS}?gh_src=jobgether`)}`;
const LINKEDIN_OUTLINK = `https://www.linkedin.com/redir/redirect?url=${encodeURIComponent(encodeURIComponent(ATS))}&urlhash=AbCd`;
const DIRECT_ATS = "https://job-boards.greenhouse.io/northwind/jobs/4012345?gh_src=careers#app";
const CAREERS_PAGE = "https://careers.northwind.example/open-roles?gh_jid=4012345";

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-application-check-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function gig(sourceId: string, externalId: string, url: string, title = "Staff Platform Engineer", company = "Northwind Robotics"): string {
  return ensureGig({ sourceId, externalId, title, company, url }, { db }).key;
}

function apply(gigKey: string, extra: { channel?: string; atsUrl?: string | null; boardUrl?: string | null; submittedAt?: string } = {}) {
  return recordApplication({
    gigKey,
    channel: extra.channel ?? "greenhouse",
    resumeUsed: null,
    answersUsed: null,
    confirmation: null,
    submittedAt: extra.submittedAt ?? daysAgo(10),
    atsUrl: extra.atsUrl,
    boardUrl: extra.boardUrl,
  }, { db });
}

const check = (input: Parameters<typeof checkPriorApplication>[0], windowDays?: number) =>
  checkPriorApplication(input, { db, now: NOW, windowDays });

describe("checkPriorApplication: one job reached through several channels", () => {
  let firstKey: string;

  beforeEach(() => {
    // The first application: found on LinkedIn, sent on the employer's Greenhouse form.
    firstKey = gig("linkedin", "3900000001", LINKEDIN);
    apply(firstKey, { atsUrl: ATS, boardUrl: LINKEDIN });
  });

  it("stores the ATS URL and the board URL on the application", () => {
    const [stored] = listApplications({ db });
    expect(stored).toMatchObject({ gigKey: firstKey, atsUrl: ATS, boardUrl: LINKEDIN });
  });

  it("a LinkedIn repost (a new post id) the scan stored resolves to the one prior application", () => {
    gig("linkedin", "3900000999", "https://www.linkedin.com/jobs/view/3900000999/", "Staff Platform Engineer (Remote, US)", "Northwind Robotics, Inc.");
    const result = check({ url: REPOST });
    expect(result.alreadyApplied).toBe(true);
    expect(result.gigKey).toBe("linkedin:3900000999");
    expect(result.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[firstKey, "same-employer-title"]]);
  });

  it("a repost URL gigradar has never seen resolves by the employer and title the caller read off the page", () => {
    const result = check({ url: REPOST, company: "Northwind Robotics", title: "Staff Platform Engineer" });
    expect(result.gigKey).toBeNull();
    expect(result.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[firstKey, "same-employer-title"]]);
  });

  it.each([
    ["a Jobgether out-link", JOBGETHER_OUTLINK, "jobgether"],
    ["a LinkedIn out-link (double-encoded)", LINKEDIN_OUTLINK, "linkedin"],
  ])("%s resolves to the Greenhouse job and to the one prior application", (_label, url, channel) => {
    const result = check({ url });
    expect(result.resolved).toMatchObject({ channel, ats: { identity: "greenhouse:4012345" } });
    expect(result.priorApplications.map((p) => [p.gigKey, p.match, p.matchedOn])).toEqual([[firstKey, "same-job", "greenhouse:4012345"]]);
  });

  it.each([
    ["the direct ATS URL", DIRECT_ATS],
    ["the employer careers page carrying gh_jid", CAREERS_PAGE],
  ])("%s resolves to the one prior application", (_label, url) => {
    const result = check({ url });
    expect(result.resolved?.ats?.identity).toBe("greenhouse:4012345");
    expect(result.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[firstKey, "same-job"]]);
  });

  it("matches the board URL itself (a later check from the same LinkedIn post)", () => {
    const result = check({ url: "https://linkedin.com/jobs/view/3900000001?trk=public_jobs" });
    expect(result.gigKey).toBe(firstKey);
    expect(result.priorApplications.map((p) => [p.gigKey, p.match, p.matchedOn])).toEqual([[firstKey, "same-job", "gig"]]);
  });

  it("matches on the stored board URL when the gig was recorded under the ATS link", () => {
    closeDb();
    db = getDb({ path: path.join(tmpDir, "other.db") });
    const key = gig("greenhouse", "4012345", ATS);
    apply(key, { boardUrl: "https://www.theladders.com/job/staff-platform-engineer-northwind-remote_77001122" });
    const result = check({ url: "https://www.theladders.com/job/staff-platform-engineer-northwind-remote_77001122?utm_source=mail" });
    expect(result.priorApplications.map((p) => [p.gigKey, p.matchedOn])).toEqual([[key, "https://www.theladders.com/job/staff-platform-engineer-northwind-remote_77001122"]]);
  });

  it("says what it found in one line", () => {
    const [prior] = check({ url: DIRECT_ATS }).priorApplications;
    expect(describePriorApplication(prior!)).toBe(
      `already applied: Staff Platform Engineer at Northwind Robotics via greenhouse on ${daysAgo(10).slice(0, 10)} [same job (greenhouse:4012345), gig ${firstKey}]`,
    );
  });
});

describe("checkPriorApplication: what does not count", () => {
  it("a different role at the same employer, or the same title at another employer, is not a prior application", () => {
    apply(gig("linkedin", "1", LINKEDIN), { atsUrl: ATS });
    expect(check({ url: "https://boards.greenhouse.io/northwind/jobs/4019999", company: "Northwind Robotics", title: "Senior Platform Engineer" }).alreadyApplied).toBe(false);
    expect(check({ url: "https://boards.greenhouse.io/southwind/jobs/4019998", company: "Southwind Labs", title: "Staff Platform Engineer" }).alreadyApplied).toBe(false);
  });

  it("the same employer and title counts within 90 days; the same job counts at any age", () => {
    expect(PRIOR_APPLICATION_WINDOW_DAYS).toBe(90);
    apply(gig("linkedin", "1", LINKEDIN), { atsUrl: ATS, submittedAt: daysAgo(120) });
    expect(check({ url: REPOST, company: "Northwind Robotics", title: "Staff Platform Engineer" }).alreadyApplied).toBe(false);
    expect(check({ url: REPOST, company: "Northwind Robotics", title: "Staff Platform Engineer" }, 180).alreadyApplied).toBe(true);
    expect(check({ url: DIRECT_ATS }).priorApplications.map((p) => p.match)).toEqual(["same-job"]);
  });

  it("rejects a URL that is not http(s), and a check with nothing to check", () => {
    expect(() => check({ url: "javascript:alert(1)" })).toThrow(/http\(s\) URL/);
    expect(() => check({})).toThrow(/job url, a gig key, or a company and title/);
    expect(() => check({ gigKey: "nope:1" })).toThrow(/no gig with key/);
  });
});

describe("checkPriorApplication: imported histories take part", () => {
  it("an imported row (a legacy log) with only an out-link stores the ATS job it wraps", () => {
    const [imported] = importApplications([
      { url: JOBGETHER_OUTLINK, title: "Staff Platform Engineer", company: "Northwind Robotics", channel: "jobgether", submittedAt: daysAgo(30) },
    ], { db });
    expect(listApplications({ db })[0]).toMatchObject({ atsUrl: `${ATS}?gh_src=jobgether`, boardUrl: JOBGETHER_OUTLINK });
    expect(check({ url: DIRECT_ATS }).priorApplications.map((p) => p.gigKey)).toEqual([imported!.gigKey]);
    expect(check({ url: CAREERS_PAGE }).priorApplications.map((p) => p.gigKey)).toEqual([imported!.gigKey]);
  });

  it("an imported row with separate ATS and board URLs joins the stored gig either names", () => {
    const key = gig("linkedin", "3900000001", LINKEDIN);
    const [imported] = importApplications([
      { url: "https://example-tracker.invalid/row/17", atsUrl: ATS, boardUrl: LINKEDIN, title: "Staff Platform Engineer", channel: "manual" },
    ], { db });
    expect(imported!.gigKey).toBe(key);
    expect(check({ url: LINKEDIN_OUTLINK }).priorApplications.map((p) => p.gigKey)).toEqual([key]);
  });

  it("a tracker row reconciled from a board's applied list", () => {
    const tracker: StatusTracker = {
      id: "exampleboard",
      label: "Example Board",
      auth: "browser-session",
      listUrl: "https://board.example.com/applications",
      labels: { applied: { stage: "applied" } },
      jobIdFromUrl: (url) => url.match(/^https:\/\/board\.example\.com\/jobs\/(\d+)/)?.[1],
      fetchApplications: async () => [],
    };
    reconcileTrackerRows(tracker, [{
      company: "Northwind Robotics",
      title: "Staff Platform Engineer",
      stageLabel: "Applied",
      jobUrl: "https://board.example.com/jobs/5550001",
      jobId: "5550001",
      appliedAt: daysAgo(20),
    }], { db, now: NOW });
    const [tracked] = listApplications({ db });
    expect(tracked).toBeDefined();
    // The board link itself, and a repost of the role elsewhere.
    expect(check({ url: "https://board.example.com/jobs/5550001" }).priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[tracked!.gigKey, "same-job"]]);
    expect(check({ url: DIRECT_ATS, company: "Northwind Robotics", title: "Staff Platform Engineer" }).priorApplications.map((p) => [p.gigKey, p.match]))
      .toEqual([[tracked!.gigKey, "same-employer-title"]]);
  });
});

describe("findDuplicateApplication with the job's URLs", () => {
  it("counts an application whose ATS URL names the same job, however old, under another company spelling", () => {
    apply(gig("linkedin", "1", LINKEDIN, "Platform Engineer IV", "NW Robotics"), { atsUrl: ATS, submittedAt: daysAgo(400) });
    const key = gig("jobgether", "66f0c0ffee", JOBGETHER_OUTLINK);
    expect(findDuplicateApplication({ gigKey: key, company: "Northwind Robotics", role: "Staff Platform Engineer" }, { db, now: NOW })).toBeNull();
    expect(findDuplicateApplication({ gigKey: key, company: "Northwind Robotics", role: "Staff Platform Engineer", urls: [JOBGETHER_OUTLINK] }, { db, now: NOW }))
      .toMatchObject({ gigKey: "linkedin:1", inFlight: false });
  });
});

describe("checkPriorApplication: duplicates #475 found", () => {
  it("a reworded title at the same employer, 4 days later, is a similar-title match", () => {
    const first = gig("greenhouse", "4012345", ATS, "Senior Software Engineer, Platform", "Northwind Robotics");
    apply(first, { submittedAt: daysAgo(4) });
    const key = gig("jobgether", "66f0c0aaaa", "https://jobgether.com/offer/66f0c0aaaa", "Senior Platform Engineer", "Northwind Robotics Inc.");
    const result = check({ gigKey: key });
    expect(result.alreadyApplied).toBe(true);
    expect(result.priorApplications.map((p) => [p.gigKey, p.match, p.matchedOn])).toEqual([[first, "similar-title", "company+similar-title"]]);
    expect(describePriorApplication(result.priorApplications[0]!)).toContain("same employer, similar title");
    // Another seniority is another role.
    const staff = gig("jobgether", "66f0c0bbbb", "https://jobgether.com/offer/66f0c0bbbb", "Staff Platform Engineer", "Northwind Robotics");
    expect(check({ gigKey: staff }).alreadyApplied).toBe(false);
  });

  it("a gig with no company is matched under the employer its apply URL names", () => {
    const first = ensureGig({ sourceId: "talenthop", externalId: "a1", title: "Staff Platform Engineer", url: "https://talenthop.example/jobs/a1", applyUrl: ATS }, { db }).key;
    apply(first, { submittedAt: daysAgo(4) });
    const key = ensureGig({
      sourceId: "jobgether", externalId: "b2", title: "Staff Platform Engineer (Remote)", url: "https://jobgether.com/offer/b2",
      applyUrl: "https://boards.greenhouse.io/northwind/jobs/4019999",
    }, { db }).key;
    const result = check({ gigKey: key });
    // The URL's employer is only matched on, never reported as the gig's company.
    expect(result.company).toBeNull();
    expect(result.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[first, "same-employer-title"]]);
    // And a caller who names the employer matches it too.
    expect(check({ company: "Northwind", title: "Staff Platform Engineer" }).priorApplications.map((p) => p.gigKey)).toEqual([first]);
  });

  it("two no-company listings on one board with the same title are not one employer", () => {
    const first = ensureGig({ sourceId: "fractionaljobs", externalId: "stealth-fintech", title: "Fractional CTO", url: "https://www.fractionaljobs.io/jobs/fractional-cto-at-stealth-fintech" }, { db }).key;
    apply(first, { channel: "fractionaljobs", submittedAt: daysAgo(4) });
    expect(check({ url: "https://www.fractionaljobs.io/jobs/fractional-cto-at-health-startup", title: "Fractional CTO" }).alreadyApplied).toBe(false);
    const key = ensureGig({ sourceId: "fractionaljobs", externalId: "health-startup", title: "Fractional CTO", url: "https://www.fractionaljobs.io/jobs/fractional-cto-at-health-startup" }, { db }).key;
    expect(check({ gigKey: key }).alreadyApplied).toBe(false);
  });

  it("a recruiter's LinkedIn repost matches the marketplace job once the two are linked", () => {
    const market = "https://marketplace.example/jobs/northwind-staff-platform-42";
    const recruiterPost = "https://www.linkedin.com/jobs/view/3900000777/?trk=public";
    const first = gig("marketplace", "42", market);
    apply(first, { channel: "marketplace", submittedAt: daysAgo(30) });
    gig("linkedin", "3900000777", "https://www.linkedin.com/jobs/view/3900000777/", "Platform Lead (Contract)", "Talent Partners LLC");
    expect(check({ url: recruiterPost }).alreadyApplied).toBe(false);
    linkJobUrls([recruiterPost, market], { db });
    const result = check({ url: recruiterPost });
    expect(result.alreadyApplied).toBe(true);
    expect(result.priorApplications.map((p) => [p.gigKey, p.match])).toEqual([[first, "same-job"]]);
  });
});
