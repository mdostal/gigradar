import { describe, expect, it } from "vitest";
import type { InboxMessage } from "../../inbox/classify.js";
import {
  deleteApplicationCohort,
  getApplicationCohort,
  listApplicationCohorts,
  upsertApplicationCohort,
} from "../../store/application-cohorts.js";
import { UNPARSED_ANSWERS_KEY, countRecentApplications, importApplications, listApplications, listStageHistory } from "../../store/applications.js";
import { countCompanyRollingApplications } from "../../store/company-policies.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import {
  classifyHistoryMail,
  importApplicationHistory,
  parseCsv,
  parseLinkedInAnswers,
  parseLinkedInApplicationsCsv,
  parseLinkedInDate,
} from "../importers.js";

const HEADER = "Application Date,Contact Email,Company Name,Job Title,Job Url,Resume Name,Question And Answers";
const CSV = [
  HEADER,
  `"11/24/26, 10:12 AM",owner@example.com,Northwind Robotics,Fractional CTO,http://www.linkedin.com/jobs/view/4100000001,cto-resume.pdf,"How many years of leadership experience do you have?:12 | Are you authorized to work in the US?:Yes"`,
  `"11/25/26, 3:45 PM",owner@example.com,Lakeshore Analytics,VP Engineering,https://www.linkedin.com/jobs/view/vp-engineering-at-lakeshore-4100000002,vp-resume.pdf,`,
  // The same job again (same id, other URL form): folded into row 2.
  `"11/24/26, 10:20 AM",owner@example.com,Northwind Robotics,Fractional CTO,https://www.linkedin.com/jobs/view/4100000001/,,`,
  `"11/26/26, 9:00 AM",owner@example.com,,Head of Data,,,`,
].join("\n");

function mail(id: string, sender: string, subject: string, body: string, receivedAt = Date.UTC(2026, 10, 24, 12)): InboxMessage {
  return { id, threadId: `t-${id}`, receivedAt, sender, subject, body };
}

describe("parseCsv", () => {
  it("reads quoted commas, doubled quotes, line breaks in a field and a BOM", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi""\nthere"\n\n')).toEqual([["a", "b"], ["x, y", 'say "hi"\nthere']]);
  });
});

describe("parseLinkedInApplicationsCsv", () => {
  it("keeps the resume and the answers, and folds a repeated job id into its first row", () => {
    const parsed = parseLinkedInApplicationsCsv(CSV);
    expect(parsed.applications).toHaveLength(2);
    expect(parsed.applications[0]).toMatchObject({
      ref: "linkedin-csv row 2",
      company: "Northwind Robotics",
      title: "Fractional CTO",
      at: "2026-11-24T10:12:00.000Z",
      dateKnown: true,
      channel: "linkedin",
      resumeUsed: "cto-resume.pdf",
      sentFrom: "owner@example.com",
      answersUsed: {
        "How many years of leadership experience do you have?": "12",
        "Are you authorized to work in the US?": "Yes",
      },
    });
    expect(parsed.applications[1]).toMatchObject({ title: "VP Engineering", answersUsed: null, at: "2026-11-25T15:45:00.000Z" });
    expect(parsed.duplicates).toEqual([{ ref: "linkedin-csv row 4", sameAs: "linkedin-csv row 2" }]);
    expect(parsed.skipped).toEqual([{ ref: "linkedin-csv row 5", reason: "no company or job title" }]);
  });

  it("folds the same employer and title within 45 days even without a job id", () => {
    const csv = [HEADER,
      `"1/5/26, 9:00 AM",,Acme,Staff Engineer,,,`,
      `"2/1/26, 9:00 AM",,Acme Inc.,Staff Engineer,,b.pdf,`,
      `"4/1/26, 9:00 AM",,Acme,Staff Engineer,,,`,
    ].join("\n");
    const parsed = parseLinkedInApplicationsCsv(csv);
    expect(parsed.applications.map((a) => a.ref)).toEqual(["linkedin-csv row 2", "linkedin-csv row 4"]);
    expect(parsed.applications[0]!.resumeUsed).toBe("b.pdf");
  });

  it("rejects a file that is not the applications export", () => {
    expect(() => parseLinkedInApplicationsCsv("Name,Email\nx,y")).toThrow(/Company Name/);
  });

  it("reads LinkedIn dates and keeps unreadable answers whole", () => {
    expect(parseLinkedInDate("4/12/26, 3:45 PM")).toBe("2026-04-12T15:45:00.000Z");
    expect(parseLinkedInDate("12/1/2026 12:05 AM")).toBe("2026-12-01T00:05:00.000Z");
    expect(parseLinkedInDate("2/30/26")).toBeUndefined();
    expect(parseLinkedInDate("")).toBeUndefined();
    expect(parseLinkedInAnswers("Do you need sponsorship? No | free text without a pair")).toEqual({
      "Do you need sponsorship?": "No",
      [UNPARSED_ANSWERS_KEY]: "free text without a pair",
    });
    expect(parseLinkedInAnswers("  ")).toBeNull();
  });
});

describe("classifyHistoryMail", () => {
  it("reads a LinkedIn sent notice with its title and job URL", () => {
    const result = classifyHistoryMail(mail("1", "LinkedIn <jobs-noreply@linkedin.com>", "Owner, your application was sent to Northwind Robotics",
      "Your application was sent to Northwind Robotics\n\nFractional CTO\nNorthwind Robotics · Remote\nView job: https://www.linkedin.com/comm/jobs/view/4100000001/?trk=eml"));
    expect(result).toMatchObject({ kind: "receipt", platform: "linkedin", company: "Northwind Robotics", title: "Fractional CTO" });
    expect(result.urls).toEqual(["https://www.linkedin.com/jobs/view/4100000001/"]);
  });

  it("reads ATS confirmations and rejection-only proof", () => {
    expect(classifyHistoryMail(mail("2", "Lakeshore <no-reply@us.greenhouse-mail.io>", "Thank you for applying to Lakeshore Analytics",
      "We have received your application for VP Engineering.")))
      .toMatchObject({ kind: "receipt", platform: "greenhouse", company: "Lakeshore Analytics" });
    expect(classifyHistoryMail(mail("3", "Talent <talent@ashbyhq.com>", "Your application to Harbor Labs",
      "Thank you for your interest. Unfortunately, we have decided to move forward with other candidates.")))
      .toMatchObject({ kind: "rejection", platform: "ashby", company: "Harbor Labs" });
  });

  it("sets aside insurance, loans, surveys and welcome mail before anything else", () => {
    const noise = [
      mail("n1", "BCBSTX <member@bcbstx.com>", "We received your application", "Thank you for applying for coverage."),
      mail("n2", "Lender <offers@example-loans.com>", "You're pre-approved for a personal loan", "Apply now."),
      mail("n3", "Greenhouse <no-reply@greenhouse.io>", "How did we do? Candidate experience survey", "Thank you for applying."),
      mail("n4", "Wellfound <team@wellfound.com>", "Welcome to Wellfound", "Complete your profile."),
    ];
    expect(noise.map((m) => classifyHistoryMail(m).kind)).toEqual(["noise", "noise", "noise", "noise"]);
  });

  it("counts a relay's forwarded employer reply, and adds senders from options", () => {
    const relayed = mail("r1", "ApplyBlast <replies@mail.applyblast.com>", "Update on your application at Harbor Labs",
      "Harbor Labs replied about your application for the Platform Lead role.");
    expect(classifyHistoryMail(relayed)).toMatchObject({ kind: "reply", platform: "applyblast", company: "Harbor Labs" });
    const custom = mail("c1", "Board <jobs@example-board.dev>", "Application sent: Data Lead at Quarry", "Your application was submitted.");
    expect(classifyHistoryMail(custom, { platforms: [{ platform: "example-board", domains: ["example-board.dev"] }] }))
      .toMatchObject({ kind: "receipt", platform: "example-board" });
    expect(classifyHistoryMail(mail("o1", "LinkedIn <jobs-listings@linkedin.com>", "30 new jobs for you", "See jobs"))).toMatchObject({ kind: "other" });
  });
});

describe("importApplicationHistory", () => {
  const temp = useTempDb("history-import");

  it("adds new applications, then a re-run adds and changes nothing", () => {
    const first = importApplicationHistory({ linkedinCsv: CSV }, { db: temp.db() });
    expect(first).toMatchObject({ added: 2, enriched: 0, deduped: 1, unresolved: 1, skippedNoise: 0 });
    const apps = listApplications({ db: temp.db() });
    expect(apps).toHaveLength(2);
    const cto = apps.find((a) => a.title === "Fractional CTO")!;
    expect(cto).toMatchObject({ resumeUsed: "cto-resume.pdf", sentFrom: "owner@example.com", channel: "linkedin" });
    expect(cto.answersUsed).toMatchObject({ "Are you authorized to work in the US?": "Yes" });

    const again = importApplicationHistory({ linkedinCsv: CSV }, { db: temp.db() });
    expect(again).toMatchObject({ added: 0, enriched: 0, deduped: 3, unresolved: 1 });
    expect(listApplications({ db: temp.db() })).toEqual(apps);
  });

  it("fills a recorded application's missing resume, answers, sender and URL without a duplicate", () => {
    importApplications([{ url: "https://boards.greenhouse.io/northwind/jobs/77", title: "Fractional CTO", company: "Northwind Robotics", channel: "manual", submittedAt: "2026-11-20T09:00:00.000Z" }], { db: temp.db() });
    const report = importApplicationHistory({ linkedinCsv: CSV }, { db: temp.db() });
    expect(report.details[0]).toMatchObject({ result: "enriched", fields: ["resumeUsed", "answersUsed", "sentFrom", "boardUrl"] });
    expect(listApplications({ db: temp.db() }).filter((a) => a.title === "Fractional CTO")).toHaveLength(1);
    expect(importApplicationHistory({ linkedinCsv: CSV }, { db: temp.db() }).details[0]).toMatchObject({ result: "deduped" });
  });

  it("dedupes mail receipts against the export, skips noise and keeps rejection-only proof out of the caps", () => {
    importApplicationHistory({ linkedinCsv: CSV }, { db: temp.db() });
    const report = importApplicationHistory({
      mail: [{
        mailbox: "Owner@Example.com",
        messages: [
          mail("1", "LinkedIn <jobs-noreply@linkedin.com>", "Owner, your application was sent to Northwind Robotics",
            "Fractional CTO\nNorthwind Robotics · Remote\nhttps://www.linkedin.com/jobs/view/4100000001/"),
          mail("2", "BCBSTX <member@bcbstx.com>", "We received your application", "Coverage."),
          mail("3", "Harbor <no-reply@hire.lever.co>", "Your application to Harbor Labs",
            "Unfortunately we will not be moving forward. Role: https://jobs.lever.co/harbor/2b7f6f0e-1111-2222-3333-444455556666",
            Date.UTC(2026, 11, 10, 12)),
          mail("4", "Quarry <no-reply@ashbyhq.com>", "Thank you for applying to Quarry", "We received your application."),
        ],
      }],
    }, { db: temp.db() });
    // The LinkedIn receipt adds nothing new but is filed as the CSV row's evidence.
    expect(report).toMatchObject({ added: 0, enriched: 1, deduped: 0, skippedNoise: 1, unresolved: 2 });
    expect(report.details.find((d) => d.ref.endsWith(" 1"))).toMatchObject({ result: "enriched", fields: ["receipt"] });
    // The Lever rejection has a URL but no title, so it is reported, not invented.
    expect(report.details.find((d) => d.ref.endsWith(" 3"))).toMatchObject({ result: "unresolved", reason: "no job title" });
    expect(report.details.find((d) => d.ref.endsWith(" 4"))).toMatchObject({ result: "unresolved", reason: "no job URL to record it under" });

    const rejectionOnly = importApplicationHistory({
      mail: [{ mailbox: "owner@example.com", messages: [mail("5", "Harbor <no-reply@hire.lever.co>", "Update on your application: Harbor Labs",
        "Platform Lead at Harbor Labs\nUnfortunately we will not be moving forward. https://jobs.lever.co/harbor/2b7f6f0e-1111-2222-3333-444455556666",
        Date.UTC(2026, 11, 10, 12))] }],
    }, { db: temp.db() });
    expect(rejectionOnly.added).toBe(1);
    const harbor = listApplications({ db: temp.db() }).find((a) => a.company === "Harbor Labs")!;
    expect(harbor).toMatchObject({ dateKnown: false, stage: "rejected", sentFrom: "owner@example.com" });
    expect(countRecentApplications("2026-12-10T18:00:00.000Z", { db: temp.db() })).toBe(0);
  });

  it("with receiptsOnly, records from receipts only, with the receipt as evidence, and counts by month and channel", () => {
    const db = temp.db();
    const receipt = mail("r1", "LinkedIn <jobs-noreply@linkedin.com>", "Owner, your application was sent to Lakeshore Analytics",
      "VP Engineering\nLakeshore Analytics · Remote\nhttps://www.linkedin.com/jobs/view/4100000002/", Date.UTC(2026, 3, 8, 15));
    const rejection = mail("r2", "Harbor <no-reply@hire.lever.co>", "Update on your application: Harbor Labs",
      "Platform Lead at Harbor Labs\nUnfortunately we will not be moving forward. https://jobs.lever.co/harbor/2b7f6f0e-1111-2222-3333-444455556666",
      Date.UTC(2026, 4, 2, 12));
    const input = { mail: [{ mailbox: "owner@example.com", messages: [receipt, rejection] }], receiptsOnly: true };

    const dry = importApplicationHistory({ ...input, dryRun: true }, { db });
    expect(dry).toMatchObject({ added: 1, unresolved: 1, addedByMonth: { "2026-04": { linkedin: 1 } } });
    expect(dry.details.find((d) => d.ref.endsWith(" r2"))).toMatchObject({ result: "unresolved", reason: expect.stringMatching(/^no receipt/) });
    expect(listApplications({ db })).toHaveLength(0);

    expect(importApplicationHistory(input, { db })).toMatchObject({ added: 1, unresolved: 1 });
    const [app] = listApplications({ db });
    expect(app).toMatchObject({ company: "Lakeshore Analytics", dateKnown: true, submittedAt: "2026-04-08T15:00:00.000Z" });
    expect(listStageHistory({ gigKey: app!.gigKey }, { db })[0]).toMatchObject({ learnedFrom: "mail", evidence: expect.stringMatching(/^mail:owner@example.com:r1 /) });
    expect(db.prepare("SELECT gig_key, message_id FROM application_confirmation_emails").all()).toEqual([{ gig_key: app!.gigKey, message_id: "r1" }]);

    expect(importApplicationHistory(input, { db })).toMatchObject({ added: 0, enriched: 0, deduped: 1, unresolved: 1, addedByMonth: {} });
    expect(listApplications({ db })).toHaveLength(1);
  });

  it("a receipt restores the sent date of an application whose date was unknown, not one past the window", () => {
    const db = temp.db();
    importApplications([{ url: "https://www.linkedin.com/jobs/view/4100000002/", title: "VP Engineering", company: "Lakeshore Analytics",
      channel: "linkedin-easy-apply", submittedAt: "2026-12-04T18:00:00.000Z", dateKnown: false }], { db });
    const late = mail("r3", "LinkedIn <jobs-noreply@linkedin.com>", "Owner, your application was sent to Lakeshore Analytics",
      "VP Engineering\nLakeshore Analytics · Remote\nhttps://www.linkedin.com/jobs/view/4100000002/", Date.UTC(2027, 1, 9, 12));
    expect(importApplicationHistory({ mail: [{ mailbox: "owner@example.com", messages: [late] }] }, { db })).toMatchObject({ dated: 0 });
    expect(listApplications({ db })[0]).toMatchObject({ dateKnown: false });

    const real = { ...late, id: "r4", receivedAt: Date.UTC(2026, 3, 8, 15) };
    const report = importApplicationHistory({ mail: [{ mailbox: "owner@example.com", messages: [real] }] }, { db });
    expect(report).toMatchObject({ added: 0, enriched: 1, dated: 1 });
    expect(report.details[0]).toMatchObject({ fields: ["submittedAt", "receipt"] });
    expect(listApplications({ db })[0]).toMatchObject({ dateKnown: true, submittedAt: "2026-04-08T15:00:00.000Z" });
    expect(listStageHistory({ gigKey: listApplications({ db })[0]!.gigKey }, { db })[0]).toMatchObject({ at: "2026-04-08T15:00:00.000Z" });
    expect(importApplicationHistory({ mail: [{ mailbox: "owner@example.com", messages: [real] }] }, { db })).toMatchObject({ enriched: 0, deduped: 1, dated: 0 });
  });

  it("dry run reports the same diff and writes nothing", () => {
    const dry = importApplicationHistory({
      linkedinCsv: CSV, dryRun: true,
      cohorts: [{ cohortKey: "blast-aug", label: "Blast", platform: "ApplyBlast", startDate: "2026-08-12", endDate: "2026-09-01" }],
    }, { db: temp.db() });
    expect(dry).toMatchObject({ dryRun: true, added: 2, cohortsUpserted: 1 });
    expect(listApplications({ db: temp.db() })).toHaveLength(0);
    expect(listApplicationCohorts({ db: temp.db() })).toHaveLength(0);
  });
});

describe("application cohorts", () => {
  const temp = useTempDb("history-cohorts");
  const cohort = {
    cohortKey: "applyblast-2026-08", label: "ApplyBlast blast", platform: "ApplyBlast",
    startDate: "2026-08-12", endDate: "2026-09-01", verifiedRelayedCount: 4, estimatedMin: 150, estimatedMax: 300,
    evidenceNotes: "4 employer replies relayed",
  };

  it("creates, reads, updates idempotently, lists and deletes", () => {
    const created = upsertApplicationCohort(cohort, { db: temp.db(), now: "2026-12-01T00:00:00.000Z" });
    expect(created).toMatchObject({ changed: true, cohort: { platform: "applyblast", estimatedMax: 300, createdAt: "2026-12-01T00:00:00.000Z" } });
    expect(upsertApplicationCohort(cohort, { db: temp.db(), now: "2026-12-02T00:00:00.000Z" })).toMatchObject({
      changed: false, cohort: { updatedAt: "2026-12-01T00:00:00.000Z" },
    });
    const updated = upsertApplicationCohort({ ...cohort, verifiedRelayedCount: 5 }, { db: temp.db(), now: "2026-12-03T00:00:00.000Z" });
    expect(updated.cohort).toMatchObject({ verifiedRelayedCount: 5, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" });
    expect(listApplicationCohorts({ db: temp.db() }).map((c) => c.cohortKey)).toEqual(["applyblast-2026-08"]);
    expect(deleteApplicationCohort("applyblast-2026-08", { db: temp.db() })).toBe(true);
    expect(deleteApplicationCohort("applyblast-2026-08", { db: temp.db() })).toBe(false);
    expect(getApplicationCohort("applyblast-2026-08", { db: temp.db() })).toBeUndefined();
  });

  it("rejects bad windows and ranges", () => {
    expect(() => upsertApplicationCohort({ ...cohort, endDate: "2026-08-01" }, { db: temp.db() })).toThrow(/endDate/);
    expect(() => upsertApplicationCohort({ ...cohort, estimatedMin: 400 }, { db: temp.db() })).toThrow(/estimatedMin/);
    expect(() => upsertApplicationCohort({ ...cohort, startDate: "2026-02-30" }, { db: temp.db() })).toThrow(/startDate/);
  });

  it("never adds applications or counts toward company caps", () => {
    upsertApplicationCohort(cohort, { db: temp.db() });
    expect(listApplications({ db: temp.db() })).toHaveLength(0);
    expect(countCompanyRollingApplications("applyblast", 365, "2026-08-20T00:00:00.000Z", { db: temp.db() }).used).toBe(0);
  });
});
