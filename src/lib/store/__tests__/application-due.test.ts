import { expect, it, vi } from "vitest";
import { runDailyApplicationDue } from "../../../scheduler/application-due.js";
import { listNotificationEvents } from "../../notify/events.js";
import { extractDeadlines } from "../../inbox/deadlines.js";
import { applyApplicationDueRules, listApplicationDue, saveApplicationDeadline } from "../application-due.js";
import { repairUndatedMailRejections } from "../application-stages.js";
import { withTransaction } from "../db.js";
import { listApplicationLedger, listStageHistory, recordApplication, recordApplicationEvent, setApplicationStage } from "../applications.js";
import { ensureGig, getGig, recordScan, setStatus } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("application-due");
const submittedAt = "2026-02-01T00:00:00.000Z";

function seed(id: string) {
  const { key } = ensureGig({
    sourceId: "board", externalId: id, title: `Engineer ${id}`, company: "Example Company", url: `https://example.test/jobs/${id}`,
  }, { db: temp.db() });
  recordApplication({
    gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt,
  }, { db: temp.db() });
  return key;
}

const mail = (id: string, date: string, body: string) => ({
  id, threadId: "a", receivedAt: Date.parse(date), sender: "hiring@example.test", subject: "Engineer a at Example Company", body,
});

it("extracts zoned and relative deadlines and ignores a timestamp without a zone", () => {
  expect(extractDeadlines(
    "Reply by 2026-03-09T08:00:00+09:00. Interview scheduled for 2026-03-09T09:00:00-07:00. Complete the assessment within 48 hours.",
    Date.parse("2026-03-07T20:00:00Z"),
  )).toEqual([
    { kind: "assessment", dueAt: "2026-03-09T20:00:00.000Z" },
    { kind: "reply", dueAt: "2026-03-08T23:00:00.000Z" },
    { kind: "scheduled", dueAt: "2026-03-09T16:00:00.000Z" },
  ]);
  expect(extractDeadlines("Reply by 2026-03-09T08:00:00")).toEqual([]);
});

it("keeps a rescheduled mail deadline when a previous message arrives afterward", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  const newer = mail("new", "2026-02-04T00:00Z", "Please complete the assessment by 2026-02-10T12:00:00-05:00.");
  const older = mail("old", "2026-02-03T00:00Z", "Please complete the assessment within 48 hours.");
  recordInboxMessages("owner@example.test", [newer], opts);
  recordInboxMessages("owner@example.test", [older, newer], opts);
  expect(listApplicationDue({}, Date.parse("2026-02-05"), opts)).toMatchObject([
    { gigKey, kind: "assessment", at: "2026-02-10T17:00:00.000Z", source: "mail", evidence: '["owner@example.test","new"]' },
  ]);
});

it("moves a dated reply to waiting after mail has been sent on the thread", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  recordInboxMessages("owner@example.test", [
    mail("request", "2026-02-05T00:00Z", "Please reply by 2026-02-10T12:00Z."),
  ], opts);
  const now = Date.parse("2026-02-07");
  expect(listApplicationDue({}, now, opts)).toMatchObject([{ gigKey, kind: "reply" }]);

  recordInboxMessages("owner@example.test", [{
    ...mail("sent", "2026-02-06T00:00Z", "My availability is private."), sent: true,
  }], opts);
  expect(listApplicationDue({}, now, opts)).toMatchObject([{ gigKey, kind: "waiting", at: "2026-02-13T00:00:00.000Z" }]);
  expect(JSON.stringify(opts.db.prepare("SELECT * FROM inbox_followups").all())).not.toContain("My availability");
});

it("nudges and marks quiet applications once, and closes only when the posting rule is enabled", () => {
  const quiet = seed("quiet");
  const closed = seed("closed");
  const active = seed("active");
  const opts = { db: temp.db() };
  recordApplicationEvent(closed, "posting closed", { source: "tracker", at: "2026-02-03T00:00Z" }, opts);
  setApplicationStage(active, "interview", { source: "tracker", at: "2026-02-12T00:00Z" }, opts);
  const now = Date.parse("2026-02-13T00:00Z");
  const rules = { nudgeAfterDays: 3, ghostAfterDays: 10, closeWhenPostingCloses: false };
  expect(listApplicationDue(rules, now, opts)).toMatchObject([
    { gigKey: closed, kind: "waiting", quiet: true },
    { gigKey: quiet, kind: "waiting", quiet: true },
    { gigKey: active, kind: "waiting", quiet: false },
  ]);
  applyApplicationDueRules(rules, now, opts);
  expect(listStageHistory({ gigKey: quiet }, opts).at(-1)).toMatchObject({ toStage: "ghosted", learnedFrom: "automation" });
  expect(getGig(closed, opts)?.status).toBe("applied");
  applyApplicationDueRules({ ...rules, closeWhenPostingCloses: true }, now, opts);
  expect(listStageHistory({ gigKey: closed }, opts).at(-1)).toMatchObject({ toStage: "expired" });
  expect(listStageHistory({ gigKey: quiet }, opts)).toHaveLength(2);
  expect(getGig(active, opts)?.status).toBe("interview");
});

it("leaves an applied stage alone when its posting closes, and closes it once when the owner opts in", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  const noGhost = { nudgeAfterDays: 0, ghostAfterDays: 0 };
  const another = { sourceId: "board", externalId: "other", title: "Other", url: "https://example.test/jobs/other" };
  recordScan([{ sourceId: "board", isFullScan: true, gigs: [another] }], { ...opts, now: "2026-06-01T00:00:00.000Z", closeApplications: false });
  applyApplicationDueRules(noGhost, Date.parse("2026-06-02"), opts);
  expect(listStageHistory({ gigKey }, opts).map((h) => h.toStage)).toEqual(["applied"]);

  applyApplicationDueRules({ ...noGhost, closeWhenPostingCloses: true }, Date.parse("2026-06-02"), opts);
  expect(getGig(gigKey, opts)?.status).not.toBe("applied");
  // Another writer moves it back; the next daily runs leave that alone.
  setStatus(gigKey, "applied", opts);
  applyApplicationDueRules({ ...noGhost, closeWhenPostingCloses: true }, Date.parse("2026-06-03"), opts);
  applyApplicationDueRules({ ...noGhost, closeWhenPostingCloses: true }, Date.parse("2026-06-04"), opts);
  expect(listStageHistory({ gigKey }, opts).filter((h) => h.toStage === "expired")).toHaveLength(1);
  expect(getGig(gigKey, opts)?.status).toBe("applied");
});

it("takes a late rejection over scan expiry and preserves explicit withdrawal", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  const another = { sourceId: "board", externalId: "other", title: "Other", url: "https://example.test/jobs/other" };
  recordScan([{ sourceId: "board", isFullScan: true, gigs: [another] }], { ...opts, now: "2026-06-01T00:00:00.000Z", closeApplications: false });
  expect(getGig(gigKey, opts)).toMatchObject({ status: "applied", unavailableSince: "2026-06-01T00:00:00.000Z" });
  applyApplicationDueRules({ closeWhenPostingCloses: true }, Date.parse("2026-06-02"), opts);
  expect(listStageHistory({ gigKey }, opts).at(-1)).toMatchObject({ toStage: "expired" });
  recordInboxMessages("owner@example.test", [mail("old-rejection", "2026-02-10T00:00Z", "Your application was unsuccessful.")], opts);
  expect(listStageHistory({ gigKey }, opts).at(-1)).toMatchObject({
    toStage: "rejected", learnedFrom: "mail", at: "2026-02-10T00:00:00.000Z",
  });

  setApplicationStage(gigKey, "withdrawn", { source: "manual" }, opts);
  recordInboxMessages("owner@example.test", [mail("another-rejection", "2026-02-11T00:00Z", "Your application was unsuccessful.")], opts);
  expect(listStageHistory({ gigKey }, opts).at(-1)).toMatchObject({ toStage: "withdrawn" });
});

it("records one follow-up event with upcoming deadlines and quiet applications", async () => {
  const gigKey = seed("assessment");
  seed("quiet");
  const opts = { db: temp.db() };
  saveApplicationDeadline(gigKey, {
    kind: "assessment", dueAt: "2026-02-12T00:00Z", source: "tracker", observedAt: "2026-02-10T00:00Z", evidence: "board-row",
  }, opts);
  await runDailyApplicationDue({}, Date.parse("2026-02-11"), opts);
  await runDailyApplicationDue({}, Date.parse("2026-02-11"), opts);
  const events = listNotificationEvents(opts).filter((e) => e.kind === "follow-up");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    title: "Follow-ups: 1 due within 48 hours or overdue, 1 gone quiet",
    body: expect.stringContaining("Engineer assessment, Engineer quiet"),
  });
});

it("briefs separate mail requests, flags early-stage effort, and keeps invite URLs offline", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network should be unused"));
  try {
    const requests = [
      mail("coding", "2026-02-03T00:00Z", "Please complete the coding assessment within 48 hours. "
        + "This 90-minute coding test covers algorithms in Python. Only one attempt. Webcam required. "
        + "No AI assistance. Start at https://app.codesignal.com/attempt?token=private"),
      mail("take-home", "2026-02-03T00:00Z", "Please submit the unpaid take-home assignment. Build and deploy a full app."),
      mail("recording", "2026-02-03T00:00Z", "Please complete our one-way recorded interview."),
      { ...mail("unlinked", "2026-02-04T00:00Z", "Please complete an AI interview."), subject: "Interview request", threadId: "other", sender: "talent@unrelated.test" },
    ];
    recordInboxMessages("owner@example.test", requests, opts);
    recordInboxMessages("owner@example.test", requests, opts);
    const items = listApplicationDue({}, Date.parse("2026-02-04"), opts);
    expect(items).toHaveLength(4);
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        gigKey, at: "2026-02-05T00:00:00.000Z", briefing: expect.objectContaining({
          platform: "CodeSignal", attemptLimit: 1, minutes: 90, format: "Coding assessment",
          tests: expect.stringContaining("algorithms"), languages: expect.stringContaining("Python"),
          proctoring: expect.stringContaining("Webcam"), rules: expect.stringContaining("No AI assistance"),
          provider: expect.objectContaining({ practice: "https://app.codesignal.com/assessments/practice" }),
          flags: ["At least one hour at an early application stage."],
        }),
      }),
      expect.objectContaining({ gigKey, briefing: expect.objectContaining({
        format: "Take-home assignment", flags: ["Unpaid take-home with substantial time or deliverables."],
      }) }),
      expect.objectContaining({ gigKey, briefing: expect.objectContaining({
        format: "One-way recorded interview", flags: ["One-way recording before any known human interview."],
      }) }),
      expect.objectContaining({ gigKey: null, at: null, briefing: expect.objectContaining({
        format: "AI interview", unknown: expect.arrayContaining(["platform", "stated length", "deadline with time zone"]),
      }) }),
    ]));
    expect(JSON.stringify(items)).not.toContain("token=private");
    expect(JSON.stringify(opts.db.prepare("SELECT * FROM assessment_requests").all())).not.toContain("token=private");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("counts matched rejection mail even when an undated board import was observed later", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  opts.db.prepare("UPDATE applications SET date_known = 0 WHERE gig_key = ?").run(gigKey);
  recordInboxMessages("owner@example.test", [
    mail("rejection", "2026-01-30T00:00Z", "Your application was unsuccessful."),
  ], opts);
  expect(getGig(gigKey, opts)?.outcomeReason).toBe("rejected");
  expect(listStageHistory({ gigKey }, opts).at(-1)).toMatchObject({
    toStage: "rejected", at: "2026-01-30T00:00:00.000Z", learnedFrom: "mail",
  });
});

it("records an assessment and an offer as dated stages", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  recordInboxMessages("owner@example.test", [
    mail("assessment", "2026-02-02T00:00Z", "Please complete the assessment within 48 hours."),
    mail("offer", "2026-02-03T00:00Z", "We are pleased to offer you the position."),
  ], opts);
  expect(listStageHistory({ gigKey }, opts).slice(1).map(({ toStage, at, learnedFrom }) => [toStage, at, learnedFrom]))
    .toEqual([
      ["assessment", "2026-02-02T00:00:00.000Z", "mail"],
      ["offer", "2026-02-03T00:00:00.000Z", "mail"],
    ]);
});

it("repairs a previously skipped linked rejection once", () => {
  const gigKey = seed("a");
  const opts = { db: temp.db() };
  recordInboxMessages("owner@example.test", [
    mail("historical", "2026-01-30T00:00Z", "Your application was unsuccessful."),
  ], opts);
  expect(getGig(gigKey, opts)?.status).toBe("applied");
  opts.db.prepare("UPDATE applications SET date_known = 0 WHERE gig_key = ?").run(gigKey);
  withTransaction(opts.db, () => repairUndatedMailRejections(opts.db));
  withTransaction(opts.db, () => repairUndatedMailRejections(opts.db));
  expect(getGig(gigKey, opts)).toMatchObject({ status: "archived", outcomeReason: "rejected" });
  expect(listStageHistory({ gigKey }, opts)).toMatchObject([
    { toStage: "applied" }, { toStage: "rejected", evidence: "mail:historical" },
  ]);
});

it("counts a manually marked application while keeping its submission date unknown", () => {
  const opts = { db: temp.db() };
  const { key } = ensureGig({
    sourceId: "board", externalId: "manual", title: "Engineer", url: "https://example.test/jobs/manual",
  }, opts);
  setStatus(key, "applied", { ...opts, at: submittedAt });
  setStatus(key, "interview", { ...opts, at: "2026-02-03T00:00:00.000Z" });
  expect(listApplicationLedger(opts)).toMatchObject([{ gigKey: key, stage: "interview", dateKnown: false }]);
  expect(listStageHistory({ gigKey: key }, opts)).toMatchObject([
    { toStage: "applied", fromStage: null },
    { toStage: "interview", fromStage: "applied", at: "2026-02-03T00:00:00.000Z" },
  ]);
});
