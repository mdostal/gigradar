// PANT-1966: the owner's assessment policy decides on invites from any
// mailbox before anyone opens one. Every invite, address and company here
// is invented.
import { describe, expect, it } from "vitest";
import { computeAssessmentAnalytics } from "../../metrics/assessment-analytics.js";
import type { AssessmentPolicy } from "../../types.js";
import { listApplicationDue } from "../application-due.js";
import { recordApplicationStage } from "../application-stage-record.js";
import { listApplicationLedger, listStageHistory, recordApplication, setApplicationStage } from "../applications.js";
import { listAssessmentHistory, listAssessmentRequests } from "../assessments.js";
import { ensureGig } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import { companyRollup, upsertCompany } from "../people.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("assessment-policy");

function only<T>(rows: T[]): T {
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

const POLICY: AssessmentPolicy = {
  maxMinutes: 90,
  acceptedKinds: ["take-home", "system-design"],
  requireConversationFirst: true,
  weekdaysOnly: true,
  exceptions: { researchRoles: true, minHourlyRate: 200, interestTags: ["robotics"], companies: ["Named Labs"] },
};

const domainOf = (company: string) => `${company.toLowerCase().replace(/\W+/g, "-")}.test`;

// The listing lives on the company's own site, so mail from that domain naming the role matches it.
function seed(id: string, title: string, extra: { company?: string; description?: string; rate?: { max: number; unit: "hour" } } = {}) {
  const db = temp.db();
  const company = extra.company ?? "Invented Widgets";
  const { key } = ensureGig({
    sourceId: "board", externalId: id, title, company, url: `https://${domainOf(company)}/jobs/${id}`,
    description: extra.description, rate: extra.rate,
  }, { db });
  recordApplication({
    gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-02-01T00:00:00.000Z",
  }, { db });
  return key;
}

const QUIZ = "Hello, as the next step please complete the quiz within 48 hours. The quiz has a 3 hour time limit and covers "
  + "algorithms and data structures in three timed sections. It must be completed in one sitting, and there is no going back "
  + "between sections. Anti-cheat monitoring with webcam is on throughout.";

const mail = (id: string, date: string, subject: string, body: string) => ({
  id, threadId: `thread-${id}`, receivedAt: Date.parse(date), subject, body,
  sender: `Talent Team <talent@${domainOf(subject.split(" at ").at(-1) ?? "")}>`,
});

describe("assessment policy over mail invites", () => {
  it("brings a quiz from a secondary mailbox to the due list with a decline verdict and a drafted reply", () => {
    const opts = { db: temp.db() };
    const gigKey = seed("people", "Engineering Manager", { description: "Lead and grow a team of eight engineers: people management, hiring, coaching." });
    // The live case: a secondary mailbox, a people-management role, before any conversation.
    recordInboxMessages("Side@Example.org", [
      mail("quiz", "2026-02-03T15:00Z", "Engineering Manager at Invented Widgets", QUIZ),
    ], opts, "side-gmail");

    const row = only(listAssessmentRequests({ ...opts, policy: POLICY }));
    expect(row).toMatchObject({
      gigKey, mailAccount: "side@example.org", mailSourceId: "side-gmail", humanContact: false,
      briefing: expect.objectContaining({
        kind: "algorithmic", timeCapMinutes: 180, sections: 3, oneSitting: true, antiCheat: true,
        skipRules: expect.stringMatching(/no going back/i), deadline: "2026-02-05T15:00:00.000Z",
      }),
    });

    const items = listApplicationDue({}, Date.parse("2026-02-04T00:00Z"), { ...opts, policy: POLICY });
    const due = items.find((item) => item.gigKey === gigKey && item.kind === "assessment");
    expect(due).toMatchObject({
      at: "2026-02-05T15:00:00.000Z",
      verdict: {
        verdict: "decline", reply: "decline",
        reasons: expect.arrayContaining([
          "Algorithmic puzzle is not an accepted kind.",
          "3 hours is over the 90 minutes maximum.",
          "Sent before any conversation with a person.",
          "One sitting.", "No going back between sections.", "Anti-cheat monitoring.",
        ]),
      },
      assessmentReply: { state: null, decision: null, canSend: true },
    });
    expect(due?.assessmentReply?.draft).toMatch(/Engineering Manager role/);
    expect(due?.assessmentReply?.draft).toMatch(/walkthrough of real work/);
    expect(due?.assessmentReply?.draft).toMatch(/system-design conversation/);
  });

  it("leaves the due list unchanged without a policy, and an unsettled case at ask", () => {
    const opts = { db: temp.db() };
    seed("plain", "Engineering Manager");
    recordInboxMessages("owner@example.test", [
      mail("plain", "2026-02-03T15:00Z", "Engineering Manager at Invented Widgets", QUIZ),
    ], opts);
    const [withoutPolicy] = listApplicationDue({}, Date.parse("2026-02-04T00:00Z"), opts).filter((item) => item.kind === "assessment");
    expect(withoutPolicy).not.toHaveProperty("verdict");
    expect(withoutPolicy).not.toHaveProperty("assessmentReply");
    expect(only(listAssessmentRequests(opts)).verdict).toEqual({ verdict: "ask", reasons: ["No assessment policy is set."] });

    // Nothing the invite says breaks a rule, but it does not state its kind or length.
    recordInboxMessages("owner@example.test", [
      mail("vague", "2026-02-03T16:00Z", "Engineering Manager at Invented Widgets", "Please complete the assessment within 72 hours."),
    ], opts);
    const vague = listAssessmentRequests({ ...opts, policy: { maxMinutes: 90, acceptedKinds: ["take-home"] } })
      .find((row) => row.messageId === "vague");
    expect(vague?.verdict.verdict).toBe("ask");
    expect(vague?.draft).toBeNull();
  });

  it("declines a Friday invite with a 48-hour deadline under the weekday rule, asking for a weekday window or withdrawing", () => {
    const opts = { db: temp.db() };
    const gigKey = seed("friday", "Staff Engineer", { company: "Named Labs" });
    recordInboxMessages("owner@example.test", [
      mail("friday", "2026-02-06T15:00Z", "Staff Engineer at Named Labs",
        "Please complete the take-home assessment within 48 hours. It should take about 60 minutes."),
    ], opts);
    const row = only(listAssessmentRequests({ ...opts, policy: POLICY, timezone: "America/New_York" }));
    // The weekday rule wins over the named-company exception.
    expect(row.verdict).toMatchObject({ verdict: "decline", reply: "weekday" });
    expect(row.verdict.reasons[0]).toMatch(/weekday windows only\. The deadline falls on a Sunday/);
    expect(row.draft).toMatch(/move the deadline to a weekday/);

    const withdraw = only(listAssessmentRequests({ ...opts, policy: { ...POLICY, weekendReply: "withdraw" } }));
    expect(withdraw.verdict.reply).toBe("withdraw");
    expect(withdraw.draft).toMatch(/withdrawing my application/);

    const due = listApplicationDue({}, Date.parse("2026-02-07T00:00Z"), { ...opts, policy: POLICY })
      .find((item) => item.gigKey === gigKey && item.kind === "assessment");
    expect(due?.verdict?.verdict).toBe("decline");

    // Without the weekday rule the named company makes it worth taking.
    const taken = only(listAssessmentRequests({ ...opts, policy: { ...POLICY, weekdaysOnly: false } }));
    expect(taken.verdict).toEqual({ verdict: "take", reasons: ["Exception: Named Labs is a named company."] });
  });

  it("knows a conversation happened when the application reached a screen first", () => {
    const opts = { db: temp.db() };
    const gigKey = seed("screened", "Engineering Manager");
    setApplicationStage(gigKey, "screen", { source: "manual", at: "2026-02-02T00:00:00.000Z" }, opts);
    recordInboxMessages("owner@example.test", [
      mail("after", "2026-02-03T15:00Z", "Engineering Manager at Invented Widgets", QUIZ),
    ], opts);
    const row = only(listAssessmentRequests({ ...opts, policy: POLICY }));
    expect(row.humanContact).toBe(true);
    expect(row.verdict.reasons).not.toContain("Sent before any conversation with a person.");
  });
});

describe("recordApplicationStage (MCP set_application_stage)", () => {
  it("records a declined assessment and a withdrawal after the fact, once", () => {
    const opts = { db: temp.db() };
    const gigKey = seed("later", "Engineering Manager");
    recordInboxMessages("owner@example.test", [mail("q", "2026-02-03T15:00Z", "Engineering Manager at Invented Widgets", QUIZ)], opts);

    expect(recordApplicationStage(gigKey, "assessment-declined", "2026-02-04T10:00:00Z", "Not taking a 3-hour quiz", opts))
      .toEqual({ gigKey, stage: "assessment-declined", changed: true, assessmentsDeclined: 1 });
    expect(recordApplicationStage(gigKey, "assessment-declined", "2026-02-04T10:00:00Z", "Not taking a 3-hour quiz", opts).changed).toBe(false);
    expect(only(listAssessmentRequests(opts)).decision).toBe("declined");
    // Declining the test is an event: the stage the invite moved it to stays.
    expect(listApplicationLedger(opts).find((row) => row.gigKey === gigKey)?.stage).toBe("assessment");

    const withdrawn = recordApplicationStage(gigKey, "withdrawn", "2026-02-05T10:00:00Z", undefined, opts);
    expect(withdrawn).toMatchObject({ gigKey, stage: "withdrawn", changed: true, from: "assessment" });
    expect(recordApplicationStage(gigKey, "withdrawn", "2026-02-05T10:00:00Z", undefined, opts).changed).toBe(false);
    expect(listStageHistory({ gigKey }, opts).map((row) => row.toStage)).toContain("withdrawn");
  });

  it("refuses a gig with no application", () => {
    expect(() => recordApplicationStage("board:missing", "withdrawn", undefined, undefined, { db: temp.db() })).toThrow();
  });
});

describe("company memory and what-works analytics", () => {
  it("remembers which companies screen with algorithm quizzes and at what step, and counts invites by kind and verdict", () => {
    const opts = { db: temp.db() };
    const quizGig = seed("mem-a", "Engineering Manager");
    seed("mem-b", "Staff Engineer", { company: "Other Co" });
    recordInboxMessages("owner@example.test", [
      mail("mem-a", "2026-02-03T15:00Z", "Engineering Manager at Invented Widgets", QUIZ),
      mail("mem-b", "2026-02-04T15:00Z", "Staff Engineer at Other Co",
        "Please complete the take-home assessment within 7 days. It should take about 60 minutes."),
    ], opts);

    const history = listAssessmentHistory({ ...opts, policy: POLICY });
    expect(history.map(({ company, kind, step, beforeConversation, verdict }) => ({ company, kind, step, beforeConversation, verdict }))).toEqual([
      { company: "Invented Widgets", kind: "algorithmic", step: "applied", beforeConversation: true, verdict: "decline" },
      { company: "Other Co", kind: "take-home", step: "applied", beforeConversation: true, verdict: "decline" },
    ]);

    const company = upsertCompany({ name: "Invented Widgets" }, opts);
    const rollup = companyRollup(company.id, opts);
    expect(rollup?.assessments.algorithmQuizSteps).toEqual(["applied (before any conversation)"]);
    expect(rollup?.assessments.invites).toEqual([expect.objectContaining({ gigKey: quizGig, kind: "algorithmic" })]);

    const analytics = computeAssessmentAnalytics(history, "all", Date.parse("2026-02-10T00:00Z"));
    expect(analytics).toMatchObject({ total: 2, byVerdict: { take: 0, decline: 2, ask: 0, total: 2 }, beforeConversation: 2, declined: 0 });
    expect(analytics.byKind.find((row) => row.kind === "algorithmic")).toEqual({ kind: "algorithmic", take: 0, decline: 1, ask: 0, total: 1 });
    expect(analytics.byKind.at(-1)?.kind).toBe("unknown");
    expect(computeAssessmentAnalytics(history, "7d", Date.parse("2026-03-30T00:00Z")).total).toBe(0);
  });
});
