// The application tag columns (PANT-3110): discovery_board, apply_platforms
// and tags_provenance, written by recordApplication() and
// importApplications(); channel stays the raw evidence. All data here is
// invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { openIsolatedDb } from "../db.js";
import { recordScan } from "../gigs.js";
import { importApplications, recordApplication } from "../applications.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("app-tags");
const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";

function seed(externalId: string, url = `https://jobs.example.com/roles/${externalId}`, sourceId = "exampleboard") {
  recordScan([{ sourceId, isFullScan: false, gigs: [{ sourceId, externalId, title: "Fractional CTO", company: "Northwind Robotics", url }] }], { db: temp.db() });
  return `${sourceId}:${externalId}`;
}

const base = { resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-03-02T09:00:00.000Z" };

function row(key: string) {
  return temp.db().prepare("SELECT channel, discovery_board, apply_platforms, tags_provenance FROM applications WHERE gig_key = ?").get(key) as {
    channel: string; discovery_board: string | null; apply_platforms: string | null; tags_provenance: string | null;
  };
}

describe("schema", () => {
  it("has the three columns and rejects an unknown provenance", () => {
    const columns = (temp.db().prepare("PRAGMA table_info(applications)").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(["discovery_board", "apply_platforms", "tags_provenance"]));
    const key = seed("s1");
    recordApplication({ ...base, gigKey: key, channel: "manual" }, { db: temp.db() });
    expect(() => temp.db().prepare("UPDATE applications SET tags_provenance = 'guessed' WHERE gig_key = ?").run(key)).toThrow(/CHECK/);
  });

  it("ensureColumn() adds them to an existing database, leaving old rows NULL", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-app-tags-old-"));
    const file = path.join(dir, "gigs.db");
    try {
      const first = openIsolatedDb(file);
      recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId: "o1", title: "CTO", url: "https://jobs.example.com/roles/o1" }] }], { db: first });
      first.close();
      // The shape from before PANT-3110: no tag columns, one application.
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const old = new DatabaseSync(file);
      for (const column of ["tags_provenance", "apply_platforms", "discovery_board"]) old.exec(`ALTER TABLE applications DROP COLUMN ${column}`);
      old.prepare("INSERT INTO applications (gig_key, channel, submitted_at) VALUES ('exampleboard:o1', 'linkedin-feed', '2026-01-02T00:00:00.000Z')").run();
      old.close();

      const db = openIsolatedDb(file);
      const columns = (db.prepare("PRAGMA table_info(applications)").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["discovery_board", "apply_platforms", "tags_provenance"]));
      expect({ ...db.prepare("SELECT channel, discovery_board, apply_platforms, tags_provenance FROM applications").get() }).toEqual({
        channel: "linkedin-feed", discovery_board: null, apply_platforms: null, tags_provenance: null,
      });
      expect(() => db.prepare("UPDATE applications SET tags_provenance = 'guessed'").run()).toThrow(/CHECK/);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recordApplication", () => {
  it("stores explicit discoveryBoard and applyPlatforms as given, provenance recorded", () => {
    const key = seed("r1", ATS);
    const recorded = recordApplication({ ...base, gigKey: key, channel: "manual", discoveryBoard: "wellfound", applyPlatforms: ["talenthop", "greenhouse"] }, { db: temp.db() });
    expect(recorded).toMatchObject({ discoveryBoard: "wellfound", applyPlatforms: ["talenthop", "greenhouse"], tagsProvenance: "recorded" });
    expect(row(key)).toEqual({ channel: "manual", discovery_board: "wellfound", apply_platforms: '["talenthop","greenhouse"]', tags_provenance: "recorded" });
  });

  it("derives them when omitted, still provenance recorded", () => {
    const key = seed("r2", ATS);
    recordApplication({ ...base, gigKey: key, channel: "Indeed>jobs.lever.co" }, { db: temp.db() });
    expect(row(key)).toEqual({ channel: "Indeed>jobs.lever.co", discovery_board: "indeed", apply_platforms: '["indeed","lever"]', tags_provenance: "recorded" });
  });

  it("stores unknown rather than refusing when nothing says", () => {
    const key = seed("r3");
    expect(() => recordApplication({ ...base, gigKey: key, channel: "manual" }, { db: temp.db() })).not.toThrow();
    expect(row(key)).toMatchObject({ discovery_board: "unknown", tags_provenance: "recorded" });
  });

  it("uses config platform aliases", () => {
    const key = seed("r4", ATS);
    recordApplication({ ...base, gigKey: key, channel: "pb>greenhouse" }, { db: temp.db(), platformAliases: { privateboard: { aliases: ["pb"] } } });
    expect(row(key)).toMatchObject({ discovery_board: "privateboard", apply_platforms: '["greenhouse"]' });
  });

  it("keeps channel byte-identical for every shape", () => {
    const channels = ["linkedin-feed", "tracker:wellfound", "applied-ZipRecruiter", "a>b", "Wellfound/Ashby", " Mixed Case ", "www.theladders.com", "email-alerts", "import", "naming-no-board"];
    channels.forEach((channel, i) => {
      const key = seed(`c${i}`);
      recordApplication({ ...base, gigKey: key, channel }, { db: temp.db() });
      expect(row(key).channel).toBe(channel);
      expect(row(key).tags_provenance).toBe("recorded");
    });
  });

  it("fills missing tags and submission evidence together on a legacy retry", () => {
    const db = temp.db();
    const gigKey = seed("legacy", ATS);
    db.prepare("INSERT INTO applications (gig_key, channel, submitted_at) VALUES (?, ?, ?)")
      .run(gigKey, "Indeed>Lever", base.submittedAt);
    recordApplication({
      ...base, gigKey, channel: "manual", confirmation: "receipt-01", resumeUsed: "resume.pdf",
    }, { db });
    expect(row(gigKey)).toEqual({
      channel: "Indeed>Lever", discovery_board: "indeed", apply_platforms: '["indeed","lever"]', tags_provenance: "recorded",
    });
    expect(db.prepare("SELECT confirmation, resume_used FROM applications WHERE gig_key = ?").get(gigKey))
      .toEqual({ confirmation: "receipt-01", resume_used: "resume.pdf" });
  });

  it("a retry fills tags on a row that has none and never changes recorded ones", () => {
    const key = seed("r5", ATS);
    recordApplication({ ...base, gigKey: key, channel: "linkedin-feed" }, { db: temp.db() });
    temp.db().prepare("UPDATE applications SET discovery_board = NULL, apply_platforms = NULL, tags_provenance = NULL WHERE gig_key = ?").run(key);
    recordApplication({ ...base, gigKey: key, channel: "linkedin-feed" }, { db: temp.db() });
    expect(row(key)).toEqual({ channel: "linkedin-feed", discovery_board: "linkedin", apply_platforms: '["greenhouse"]', tags_provenance: "recorded" });
    recordApplication({ ...base, gigKey: key, channel: "linkedin-feed", discoveryBoard: "wellfound" }, { db: temp.db() });
    expect(row(key).discovery_board).toBe("linkedin");
  });
});

describe("importApplications", () => {
  it("sets the three columns for each imported row", () => {
    const result = importApplications([
      { url: ATS, title: "Fractional CTO", company: "Northwind Robotics", channel: "linkedin-easy-apply", submittedAt: "2026-02-01T12:00:00.000Z" },
      { url: "https://careers.example.org/openings/4411", title: "VP Engineering", channel: "manual", discoveryBoard: "wellfound", applyPlatforms: ["careers.example.org"] },
      { url: "https://careers.example.org/openings/4412", title: "Head of Data", channel: "Referral" },
    ], { db: temp.db() });
    expect(result.map((r) => row(r.gigKey))).toEqual([
      { channel: "linkedin-easy-apply", discovery_board: "linkedin", apply_platforms: '["linkedin-easy-apply"]', tags_provenance: "recorded" },
      { channel: "manual", discovery_board: "wellfound", apply_platforms: '["careers.example.org"]', tags_provenance: "recorded" },
      { channel: "Referral", discovery_board: "unknown", apply_platforms: '["careers.example.org"]', tags_provenance: "recorded" },
    ]);
  });
});
