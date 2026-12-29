// The application sync (reconcileApplicationLedger, #672) finds a job that
// check_submit and record_application already filed under their own key
// (#564): by any URL of the job, including the alias URLs check_submit
// linked; by the open stored gig with the same employer and title; and a
// job nobody filed goes under the configured source its board maps to.
// Running the same sync twice adds nothing. All data here is invented.
import { describe, expect, it } from "vitest";
import { getGig, listGigs, recordScan } from "../gigs.js";
import { gigForApplicationUrls, listApplicationLedger, reconcileApplicationLedger, recordApplication } from "../applications.js";
import { linkJobUrls } from "../job-links.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("ledger-check-submit");

/** A configured board the owner scans, on an invented host. */
const sources = [{ id: "exampleboard", settings: { url: "https://jobs.example.com/search" } }];

const job = {
  boardUrl: "https://jobs.example.com/roles/7781",
  repostUrl: "https://reposts.example.net/view/northwind-fractional-cto",
  title: "Fractional CTO",
  company: "Northwind Robotics",
};

/** What a browser agent's run leaves: check_submit linked the repost as an alias, record_application filed the gig under the board's source and recorded it. */
function fileThroughCheckSubmit(opts: { record?: boolean } = {}) {
  const db = temp.db();
  const match = gigForApplicationUrls({ boardUrl: job.boardUrl, title: job.title, company: job.company }, { db, sources });
  linkJobUrls([job.boardUrl, job.repostUrl], { db });
  if (opts.record !== false) {
    recordApplication({
      gigKey: match.key, channel: "browser", resumeUsed: null, answersUsed: null, confirmation: null,
      submittedAt: "2026-11-02T15:00:00.000Z", boardUrl: job.boardUrl,
    }, { db });
  }
  return match;
}

describe("reconcileApplicationLedger after check_submit filed the job (#672)", () => {
  it("files under the board's source key to begin with, not import", () => {
    const match = fileThroughCheckSubmit();
    expect(match).toMatchObject({ created: true, by: "new", sourceId: "exampleboard" });
  });

  it("matches a row naming the job by the repost URL check_submit linked, with no date", () => {
    const { key } = fileThroughCheckSubmit();
    const row = { url: job.repostUrl, title: job.title, company: job.company, channel: "sync" };
    const result = reconcileApplicationLedger([row], { db: temp.db(), sources });
    expect(result).toMatchObject({ matched: 1, missing: 0, recorded: 0 });
    expect(result.rows[0]).toMatchObject({ status: "matched", matchedBy: "url", gigKey: key });
    expect(listApplicationLedger({ db: temp.db() })).toHaveLength(1);
    expect(listGigs({}, { db: temp.db() })).toHaveLength(1);
  });

  it("records a row on the gig check_submit filed when no application is on record yet, by company and title", () => {
    const { key } = fileThroughCheckSubmit({ record: false });
    const row = { url: "https://tracker.example.org/applications/5521", title: "Fractional CTO", company: "Northwind Robotics Inc.", channel: "sync", submittedAt: "2026-11-02T15:00:00.000Z" };
    const result = reconcileApplicationLedger([row], { db: temp.db(), sources });
    expect(result).toMatchObject({ matched: 0, missing: 1, recorded: 1 });
    expect(result.rows[0]!.gigKey).toBe(key);
    expect(listGigs({}, { db: temp.db() }).map((g) => g.key)).toEqual([key]);
    expect(listApplicationLedger({ db: temp.db() })).toMatchObject([{ gigKey: key, channel: "sync", submittedAt: "2026-11-02T15:00:00.000Z" }]);
  });

  it("records a row on the gig check_submit filed by any URL of the job, when no application is on record yet", () => {
    const { key } = fileThroughCheckSubmit({ record: false });
    const row = { url: `${job.boardUrl}?utm_source=sync`, title: job.title, channel: "sync" };
    const result = reconcileApplicationLedger([row], { db: temp.db(), sources });
    expect(result.rows[0]).toMatchObject({ status: "missing", recorded: true, gigKey: key });
    expect(listGigs({}, { db: temp.db() })).toHaveLength(1);
  });

  it("files a job nobody filed under the configured source its board maps to, else import", () => {
    const onBoard = { url: "https://jobs.example.com/roles/9000", title: "Interim CFO", company: "Lakeshore Analytics", channel: "sync", submittedAt: "2026-11-03T10:00:00.000Z" };
    const elsewhere = { url: "https://careers.example.org/openings/12", title: "Head of Data", company: "Harbor Freightworks", channel: "sync", submittedAt: "2026-11-03T11:00:00.000Z" };
    const result = reconcileApplicationLedger([onBoard, elsewhere], { db: temp.db(), sources });
    expect(result.rows.map((r) => getGig(r.gigKey!, { db: temp.db() })?.sourceId)).toEqual(["exampleboard", "import"]);
  });

  it("does not pick between two open stored gigs with the same employer and title", () => {
    const db = temp.db();
    recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [
      { sourceId: "exampleboard", externalId: "a", title: "Fractional CTO", company: "Northwind Robotics", url: "https://jobs.example.com/roles/a" },
      { sourceId: "exampleboard", externalId: "b", title: "Fractional CTO", company: "Northwind Robotics", url: "https://jobs.example.com/roles/b" },
    ] }], { db });
    const row = { url: "https://tracker.example.org/applications/1", title: "Fractional CTO", company: "Northwind Robotics", channel: "sync", submittedAt: "2026-11-02T15:00:00.000Z" };
    const result = reconcileApplicationLedger([row], { db, sources });
    expect(["exampleboard:a", "exampleboard:b"]).not.toContain(result.rows[0]!.gigKey);
  });

  it("adds nothing when the same sync runs twice", () => {
    fileThroughCheckSubmit({ record: false });
    const rows = [
      { url: "https://tracker.example.org/applications/5521", title: job.title, company: job.company, channel: "sync", submittedAt: "2026-11-02T15:00:00.000Z" },
      { url: job.repostUrl, title: job.title, company: job.company, channel: "sync" },
      { url: "https://jobs.example.com/roles/9000", title: "Interim CFO", company: "Lakeshore Analytics", channel: "sync", submittedAt: "2026-11-03T10:00:00.000Z" },
    ];
    reconcileApplicationLedger(rows, { db: temp.db(), sources });
    const gigs = listGigs({}, { db: temp.db() }).length;
    const applications = listApplicationLedger({ db: temp.db() });
    const again = reconcileApplicationLedger(rows, { db: temp.db(), sources });
    expect(again).toMatchObject({ missing: 0, recorded: 0, matched: 3 });
    expect(listGigs({}, { db: temp.db() })).toHaveLength(gigs);
    expect(listApplicationLedger({ db: temp.db() })).toEqual(applications);
  });
});
