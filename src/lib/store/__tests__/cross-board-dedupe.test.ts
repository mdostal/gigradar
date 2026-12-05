// PANT-1963: one job on several major job boards is one gig, matched by a
// shared employer ATS posting or by the same employer and normalised
// title, and the apply path refuses a second application to it. Every
// listing, employer and id here is invented.
import { describe, expect, it } from "vitest";
import { findDuplicateApplication } from "../../apply/dedupe.js";
import { atsListingId, boardListingId, jobBoardListing } from "../listing-identity.js";
import { ensureGig, listGigs, recordApplication, recordScan } from "../index.js";
import { resolveGigKey } from "../gigs.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("cross-board-dedupe");

describe("board and ATS listing ids", () => {
  it("reads each major board's own job id from its listing routes only", () => {
    expect(boardListingId("https://www.indeed.com/viewjob?jk=0a1b2c3d4e5f6a7b&from=serp")).toBe("indeed:0a1b2c3d4e5f6a7b");
    expect(boardListingId("https://uk.indeed.com/rc/clk?jk=0A1B2C3D4E5F6A7B&fccid=x")).toBe("indeed:0a1b2c3d4e5f6a7b");
    expect(boardListingId("https://www.indeed.com/jobs?q=engineer")).toBeUndefined();
    expect(boardListingId("https://www.ziprecruiter.com/c/Example/Job/Engineer/-in-Remote?jid=zr0001abcd")).toBe("ziprecruiter:zr0001abcd");
    expect(boardListingId("https://www.ziprecruiter.com/ek/l/AbCdEf123456")).toBe("ziprecruiter:AbCdEf123456");
    expect(boardListingId("https://www.dice.com/job-detail/11111111-2222-4333-8444-555555555555?searchlink=x")).toBe("dice:11111111-2222-4333-8444-555555555555");
    expect(boardListingId("https://www.glassdoor.com/job-listing/engineer-example-JV_KO0,8.htm?jl=1009000000001")).toBe("glassdoor:1009000000001");
    expect(boardListingId("https://builtin.com/job/staff-engineer/4100001")).toBe("builtin:4100001");
    expect(boardListingId("https://wellfound.com/company/example/jobs/3300001-founding-engineer")).toBe("wellfound:3300001");
    expect(jobBoardListing("https://wellfound.com/jobs/3300001-founding-engineer")?.url).toBe("https://wellfound.com/jobs/3300001-founding-engineer");
    expect(boardListingId("https://example.com/viewjob?jk=0a1b2c3d4e5f6a7b")).toBeUndefined();
  });

  it("reads the employer ATS posting id from the ATS URL, whichever board linked to it", () => {
    expect(atsListingId("https://boards.greenhouse.io/examplecorp/jobs/4000001?gh_src=indeed")).toBe("greenhouse:4000001");
    expect(atsListingId("https://job-boards.greenhouse.io/examplecorp/jobs/4000001")).toBe("greenhouse:4000001");
    expect(atsListingId("https://jobs.lever.co/examplecorp/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/apply")).toBe("lever:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(atsListingId("https://jobs.ashbyhq.com/examplecorp/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")).toBe("ashby:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(atsListingId("https://apply.workable.com/examplecorp/j/ABC123DEF/")).toBe("workable:examplecorp/ABC123DEF");
    expect(atsListingId("https://boards.greenhouse.io/examplecorp")).toBeUndefined();
  });
});

const indeed = {
  sourceId: "indeed", externalId: "0a1b2c3d4e5f6a7b", title: "Senior Platform Engineer", company: "Northwind Robotics",
  url: "https://www.indeed.com/viewjob?jk=0a1b2c3d4e5f6a7b",
};
const dice = {
  sourceId: "dice", externalId: "11111111-2222-4333-8444-555555555555", title: "Senior Platform Engineer (Remote)", company: "Northwind Robotics, Inc.",
  url: "https://www.dice.com/job-detail/11111111-2222-4333-8444-555555555555",
};

describe("cross-board merge at ingest", () => {
  it("merges the same employer and normalised title across two boards before anyone applied", () => {
    const db = temp.db();
    const key = recordScan([{ sourceId: "indeed", gigs: [indeed], isFullScan: false }], { db }).upserted[0]!.key;
    expect(recordScan([{ sourceId: "dice", gigs: [dice], isFullScan: false }], { db }).upserted).toEqual([{ key, inserted: false }]);
    expect(resolveGigKey(`dice:${dice.externalId}`, { db })).toBe(key);
    expect(listGigs({}, { db })).toHaveLength(1);
  });

  it("merges two boards' copies that link to the same ATS posting even when the titles differ", () => {
    const db = temp.db();
    const a = { ...indeed, title: "Platform Engineer III", applyUrl: "https://boards.greenhouse.io/northwind/jobs/4000001" };
    const b = { ...dice, title: "Sr. Platform Eng", company: "Northwind", applyUrl: "https://boards.greenhouse.io/northwind/jobs/4000001?gh_src=dice" };
    const key = recordScan([{ sourceId: "indeed", gigs: [a], isFullScan: false }], { db }).upserted[0]!.key;
    expect(recordScan([{ sourceId: "dice", gigs: [b], isFullScan: false }], { db }).upserted).toEqual([{ key, inserted: false }]);
  });

  it("keeps copies apart when their ATS postings differ, when the title differs, or when the match is ambiguous", () => {
    const db = temp.db();
    recordScan([{ sourceId: "indeed", gigs: [{ ...indeed, applyUrl: "https://boards.greenhouse.io/northwind/jobs/4000001" }], isFullScan: false }], { db });
    // Same employer and title, but a different ATS posting: two openings.
    const other = { ...dice, applyUrl: "https://boards.greenhouse.io/northwind/jobs/4000002" };
    expect(recordScan([{ sourceId: "dice", gigs: [other], isFullScan: false }], { db }).upserted[0]!.inserted).toBe(true);
    // A different title at the same employer is a different job.
    const zip = { sourceId: "ziprecruiter", externalId: "zr0001abcd", title: "Staff Platform Engineer", company: "Northwind Robotics", url: "https://www.ziprecruiter.com/jobs/x?jid=zr0001abcd" };
    expect(recordScan([{ sourceId: "ziprecruiter", gigs: [zip], isFullScan: false }], { db }).upserted[0]!.inserted).toBe(true);
    // Two stored copies already match: ambiguous, so not merged.
    const glassdoor = { sourceId: "glassdoor", externalId: "1009000000001", title: "Senior Platform Engineer", company: "Northwind Robotics", url: "https://www.glassdoor.com/job-listing/x.htm?jl=1009000000001" };
    expect(recordScan([{ sourceId: "glassdoor", gigs: [glassdoor], isFullScan: false }], { db }).upserted[0]!.inserted).toBe(true);
    expect(listGigs({}, { db })).toHaveLength(4);
  });

  it("still only merges a non-board source on company and title when the other gig is applied", () => {
    const db = temp.db();
    const direct = ensureGig({ sourceId: "careers-direct", externalId: "1", title: "Data Lead", company: "Globex", url: "https://jobs.example.test/1" }, { db }).key;
    // Two non-board sources, nothing applied: kept apart, as before PANT-1963.
    const mirror = ensureGig({ sourceId: "mirror", externalId: "2", title: "Data Lead", company: "Globex", url: "https://jobs.example.test/2" }, { db });
    expect(mirror.inserted).toBe(true);
    // A job-board copy of a role stored once merges without an application.
    const solo = ensureGig({ sourceId: "careers-direct", externalId: "3", title: "Analytics Manager", company: "Globex", url: "https://jobs.example.test/3" }, { db }).key;
    expect(ensureGig({ sourceId: "builtin", externalId: "4100001", title: "Analytics Manager", company: "Globex", url: "https://builtin.com/job/analytics-manager/4100001" }, { db }).key).toBe(solo);
    expect(direct).not.toBe(mirror.key);
  });
});

describe("apply refusal across boards", () => {
  it("refuses a second application to the merged gig, and to an unmerged copy sharing the ATS posting", () => {
    const db = temp.db();
    const key = recordScan([{ sourceId: "indeed", gigs: [{ ...indeed, applyUrl: "https://jobs.lever.co/northwind/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }], isFullScan: false }], { db }).upserted[0]!.key;
    recordApplication({ gigKey: key, channel: "indeed", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(5) }, { db });

    // The Dice copy is merged at ingest, so it is the same gig key.
    const diceKey = recordScan([{ sourceId: "dice", gigs: [dice], isFullScan: false }], { db }).upserted[0]!.key;
    expect(diceKey).toBe(key);
    expect(findDuplicateApplication({ gigKey: diceKey, company: dice.company, role: dice.title }, { db })).toMatchObject({ gigKey: key, channel: "indeed" });

    // A copy whose employer name the key cannot match, but that links to the same ATS posting.
    const odd = ensureGig({
      sourceId: "custom-feed", externalId: "z", title: "Platform role", company: "NWR Holdings",
      url: "https://feed.example.test/z", applyUrl: "https://jobs.lever.co/northwind/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/apply",
    }, { db });
    expect(findDuplicateApplication({ gigKey: odd.key, company: "NWR Holdings", role: "Platform role" }, { db })).toMatchObject({ gigKey: key });
  });
});
