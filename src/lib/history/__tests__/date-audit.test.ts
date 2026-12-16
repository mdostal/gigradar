import { expect, it } from "vitest";
import { countRecentApplications, importApplications, listApplications } from "../../store/applications.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { auditApplicationDates, markApplicationDatesUnknown } from "../date-audit.js";
import { runHistoryDatesCli } from "../dates-cli.js";
import { importApplicationHistory } from "../importers.js";

const temp = useTempDb("history-dates");
const STAMP = "2026-04-08T18:00:00.000Z";

function seed() {
  const rows = [1, 2, 3].map((n) => ({
    url: `https://www.linkedin.com/jobs/view/41000000${n}0/`, title: `Role ${n}`, company: `Company ${n}`,
    channel: "linkedin-easy-apply", submittedAt: STAMP,
  }));
  importApplications([...rows, {
    url: "https://jobs.lever.co/acme/2b7f6f0e-1111-2222-3333-444455556666", title: "Platform Lead", company: "Acme",
    channel: "lever", submittedAt: "2026-04-09T10:12:00.000Z",
  }], { db: temp.db() });
}

it("lists shared timestamps, marks the named ones date unknown, and a receipt restores the real date", () => {
  const db = temp.db();
  seed();
  const audit = auditApplicationDates({ db, minCluster: 3 });
  expect(audit).toMatchObject({ total: 4, dateUnknown: 0, datedByMonth: { "2026-04": 4 } });
  expect(audit.clusters).toEqual([{ submittedAt: STAMP, count: 3, channels: { "linkedin-easy-apply": 3 }, learnedFrom: { import: 3 } }]);

  const dry = markApplicationDatesUnknown([STAMP, "2026-01-01T00:00:00Z"], { db, dryRun: true });
  expect(dry).toEqual({ dryRun: true, marked: 3, byMonth: { "2026-04": { "linkedin-easy-apply": 3 } }, notFound: ["2026-01-01T00:00:00.000Z"] });
  expect(auditApplicationDates({ db }).dateUnknown).toBe(0);

  expect(markApplicationDatesUnknown([STAMP], { db }).marked).toBe(3);
  expect(markApplicationDatesUnknown([STAMP], { db }).marked).toBe(0);
  expect(auditApplicationDates({ db, minCluster: 3 })).toMatchObject({ dateUnknown: 3, clusters: [] });
  expect(countRecentApplications("2026-04-09T12:00:00.000Z", { db })).toBe(1);

  const receipt = {
    id: "m1", threadId: "t1", receivedAt: Date.UTC(2026, 3, 21, 14), sender: "LinkedIn <jobs-noreply@linkedin.com>",
    subject: "Owner, your application was sent to Company 2", body: "Role 2\nCompany 2 · Remote\nhttps://www.linkedin.com/jobs/view/4100000020/",
  };
  expect(importApplicationHistory({ mail: [{ mailbox: "owner@example.com", messages: [receipt] }], receiptsOnly: true }, { db }))
    .toMatchObject({ added: 0, dated: 1 });
  expect(listApplications({ db }).find((a) => a.company === "Company 2")).toMatchObject({ dateKnown: true, submittedAt: "2026-04-21T14:00:00.000Z" });
});

it("the CLI prints the audit and refuses a dry run without --unmark", () => {
  seed();
  const lines: string[] = [];
  runHistoryDatesCli(["--min-cluster", "3"], { print: (l) => lines.push(l) }, { db: temp.db() });
  expect(lines[0]).toBe("4 applications, 0 with the date unknown.");
  expect(lines).toContain(`  ${STAMP}  3  [linkedin-easy-apply 3]  learned from import 3`);
  expect(() => runHistoryDatesCli(["--dry-run"], { print: () => {} }, { db: temp.db() })).toThrow(/--dry-run goes with --unmark/);
});
