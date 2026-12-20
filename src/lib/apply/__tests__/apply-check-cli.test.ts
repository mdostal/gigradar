// apply:check and apply:import-log (#367). Every company, title, id and URL here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordApplication } from "../../store/applications.js";
import { closeDb, getDb } from "../../store/db.js";
import { ensureGig } from "../../store/gigs.js";
import { ALREADY_APPLIED_EXIT, parseApplyCheckArgs, runApplyCheck } from "../check-cli.js";
import { parseImportLogArgs, parseLegacyLog, runImportLog } from "../import-log-cli.js";

const NOW = "2026-12-05T12:00:00.000Z";
const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";
const OUTLINK = `https://jobgether.com/offer/66f0c0ffee/apply?redirect=${encodeURIComponent(ATS)}`;

let tmpDir: string;
let db: DatabaseSync;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-check-cli-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const run = (argv: string[]) => {
  const lines: string[] = [];
  const out = runApplyCheck(parseApplyCheckArgs(argv), (l) => lines.push(l), { db, now: NOW });
  return { ...out, lines };
};

describe("apply:check", () => {
  it("exits 0 with nothing on record, 2 with an earlier application to the same job", () => {
    expect(run([OUTLINK]).exitCode).toBe(0);
    const key = ensureGig({ sourceId: "linkedin", externalId: "3900000001", title: "Staff Platform Engineer", company: "Northwind Robotics", url: "https://www.linkedin.com/jobs/view/3900000001/" }, { db }).key;
    recordApplication({ gigKey: key, channel: "greenhouse", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-20T00:00:00.000Z", atsUrl: ATS }, { db });
    const { exitCode, lines } = run([OUTLINK]);
    expect(exitCode).toBe(ALREADY_APPLIED_EXIT);
    expect(lines.join("\n")).toContain("channel: jobgether; ATS job: greenhouse:4012345");
    expect(lines.join("\n")).toContain(`already applied: Staff Platform Engineer at Northwind Robotics via greenhouse on 2026-11-20 [same job (greenhouse:4012345), gig ${key}]`);
    const json = run([OUTLINK, "--json"]);
    expect(JSON.parse(json.lines[0]!)).toMatchObject({ alreadyApplied: true, priorApplications: [{ gigKey: key, match: "same-job" }] });
  });

  it("rejects bad arguments", () => {
    expect(() => parseApplyCheckArgs([])).toThrow(/give a job URL/);
    expect(() => parseApplyCheckArgs(["https://a.example/1", "https://a.example/2"])).toThrow(/one URL/);
    expect(() => parseApplyCheckArgs(["--title"])).toThrow(/needs a value/);
    expect(parseApplyCheckArgs(["--company", "Acme", "--title", "Engineer", "--window-days", "30"])).toMatchObject({ company: "Acme", title: "Engineer", windowDays: 30 });
  });
});

describe("apply:import-log", () => {
  const LOG = [
    "Date\tCompany\tRole\tLink\tApply URL\tVia\tStatus",
    `2026-10-01\tNorthwind Robotics\tStaff Platform Engineer\t${OUTLINK}\t\tjobgether\tinterview`,
    "2026-10-03\tSouthwind Labs\tPlatform Lead\thttps://www.linkedin.com/jobs/view/3900000777/\thttps://jobs.lever.co/southwind/0f0e0d0c-0b0a-4908-8706-050403020100\t\t",
  ].join("\n");

  it("reads aliased headers and a default channel", () => {
    const rows = parseLegacyLog(LOG, "manual");
    expect(rows[0]).toMatchObject({ url: OUTLINK, title: "Staff Platform Engineer", company: "Northwind Robotics", channel: "jobgether", submittedAt: "2026-10-01T00:00:00.000Z", stage: "interview" });
    expect(rows[1]).toMatchObject({ channel: "manual", atsUrl: "https://jobs.lever.co/southwind/0f0e0d0c-0b0a-4908-8706-050403020100" });
    expect(() => parseLegacyLog("company\ttitle\nAcme\tEngineer")).toThrow(/no url column/);
    expect(() => parseLegacyLog("url\ttitle\tstage\nhttps://a.example/1\tX\tinterviewing")).toThrow(/not an application stage/);
  });

  it("an imported legacy row takes part in the check, by ATS URL and by the board out-link", () => {
    const io = { readFile: () => LOG, print: () => {} };
    const { report } = runImportLog(parseImportLogArgs(["log.tsv"]), io, { db });
    expect(report.rows.map((r) => r.recorded)).toEqual([true, true]);
    expect(run(["https://job-boards.greenhouse.io/northwind/jobs/4012345"]).check.priorApplications.map((p) => p.gigKey)).toEqual([report.rows[0]!.gigKey]);
    expect(run(["https://jobs.lever.co/southwind/0f0e0d0c-0b0a-4908-8706-050403020100/apply"]).exitCode).toBe(ALREADY_APPLIED_EXIT);
    // Importing again changes nothing.
    expect(runImportLog(parseImportLogArgs(["log.tsv"]), io, { db }).report.rows.map((r) => [r.status, r.recorded])).toEqual([["matched", false], ["matched", false]]);
  });

  it("a dry run lists the missing rows by line and records nothing", () => {
    const printed: string[] = [];
    const { report } = runImportLog(parseImportLogArgs(["log.tsv", "--dry-run"]), { readFile: () => LOG, print: (l) => printed.push(l) }, { db });
    expect(report).toMatchObject({ dryRun: true, matched: 0, missing: 2, recorded: 0 });
    expect(printed[0]).toBe("2 rows: 0 already on record, 2 missing; nothing imported (dry run).");
    expect(printed[1]).toContain("line 2: 2026-10-01  Northwind Robotics, Staff Platform Engineer");
    expect(printed[2]).toContain("line 3: 2026-10-03  Southwind Labs, Platform Lead");
    expect(run(["https://jobs.lever.co/southwind/0f0e0d0c-0b0a-4908-8706-050403020100/apply"]).exitCode).not.toBe(ALREADY_APPLIED_EXIT);
  });
});
