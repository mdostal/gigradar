import { describe, expect, it } from "vitest";
import { DUE_PAGE_MAX_CHARS, listApplicationDue, pageApplicationDue, saveApplicationDeadline, type ApplicationDueItem } from "../application-due.js";
import { matchAssessmentRequest } from "../assessment-match.js";
import { recordApplication } from "../applications.js";
import { ensureGig } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("application-due-page");
const submittedAt = "2026-01-20T00:00:00.000Z";

function seed(id: string, title: string, company: string, applyUrl?: string) {
  const { key } = ensureGig({
    sourceId: "board", externalId: id, title, company, url: `https://board.test/jobs/${id}`, ...(applyUrl ? { applyUrl } : {}),
  }, { db: temp.db() });
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt }, { db: temp.db() });
  return key;
}

const invite = (id: string, sender: string, subject: string, receivedAt: string, body = "Please complete the coding assessment.") => ({
  id, threadId: id, receivedAt: Date.parse(receivedAt), sender, subject, body,
});

describe("matching a mail assessment to an application", () => {
  const candidates = [
    { gigKey: "platform", title: "Platform Engineer", company: "Acme Inc.", url: "https://board.test/1", applyUrl: null },
    { gigKey: "data", title: "Data Engineer", company: "Acme Inc.", url: "https://board.test/2", applyUrl: null },
    { gigKey: "cto", title: "Fractional CTO", company: "Globex", url: "https://board.test/3", applyUrl: "https://careers.initech-jobs.test/cto" },
  ];
  const clue = (sender: string, subject: string) => ({ sender, subject, title: null, company: null });

  it("links by sender domain, with the role breaking a tie between applications at one company", () => {
    expect(matchAssessmentRequest(clue("noreply@acme.io", "Your assessment for Platform Engineer"), candidates))
      .toEqual({ gigKey: "platform", by: ["domain", "role"] });
    expect(matchAssessmentRequest(clue("noreply@acme.io", "Your coding assessment"), candidates)).toBeNull();
  });

  it("links by the company named in the subject or display name, or the host the application went to", () => {
    expect(matchAssessmentRequest(clue("tests@hackerrank.test", "Globex invited you to a coding test"), candidates))
      .toEqual({ gigKey: "cto", by: ["company"] });
    expect(matchAssessmentRequest(clue("Globex Hiring <tests@hackerrank.test>", "Coding test"), candidates))
      .toEqual({ gigKey: "cto", by: ["company"] });
    expect(matchAssessmentRequest(clue("ats@careers.initech-jobs.test", "Next step"), candidates))
      .toEqual({ gigKey: "cto", by: ["domain"] });
  });

  it("never links by a role alone or by a board's sender", () => {
    expect(matchAssessmentRequest(clue("tests@hackerrank.test", "Fractional CTO assessment"), candidates)).toBeNull();
    expect(matchAssessmentRequest(clue("alerts@board.test", "Your assessment"), candidates)).toBeNull();
  });

  it("links an unlinked mail invite in the due list and gives an unmatched one its sender and subject", () => {
    const opts = { db: temp.db() };
    recordInboxMessages("owner@example.test", [
      invite("linked", "noreply@acme.io", "Your assessment for Platform Engineer", "2026-02-01T00:00Z"),
      invite("unknown", "talent@unrelated.test", "Complete your skills test", "2026-02-01T00:00Z"),
    ], opts);
    // The sweep now links known applications immediately. Import these
    // afterwards to exercise the due list's fallback for still-unlinked mail.
    const platform = seed("p", "Platform Engineer", "Acme Inc.");
    seed("d", "Data Engineer", "Acme Inc.");
    const assessments = listApplicationDue({}, Date.parse("2026-02-02"), opts).filter(({ kind }) => kind === "assessment");
    expect(assessments).toHaveLength(2);
    expect(assessments).toEqual(expect.arrayContaining([
      expect.objectContaining({ gigKey: platform, title: "Platform Engineer", company: "Acme Inc.", stage: "applied", matchedBy: ["domain", "role"] }),
      expect.objectContaining({ gigKey: null, sender: "talent@unrelated.test", subject: "Complete your skills test" }),
    ]));
    expect(assessments.find(({ gigKey }) => gigKey)).not.toHaveProperty("sender");
  });
});

describe("expiring assessments", () => {
  it("drops an assessment whose deadline passed and an undated one older than the configured age", () => {
    const gigKey = seed("e", "Platform Engineer", "Acme Inc.");
    const opts = { db: temp.db() };
    recordInboxMessages("owner@example.test", [
      invite("dated", "talent@unrelated.test", "Coding test", "2026-02-01T00:00Z", "Please complete the coding assessment within 48 hours."),
      invite("undated", "talent@other.test", "Skills quiz", "2026-01-20T00:00Z"),
      invite("fresh", "talent@third.test", "Your challenge", "2026-02-08T00:00Z"),
    ], opts);
    saveApplicationDeadline(gigKey, {
      kind: "assessment", dueAt: "2026-02-05T00:00Z", source: "tracker", evidence: "board-row", observedAt: "2026-02-01T00:00Z",
    }, opts);
    const now = Date.parse("2026-02-10T00:00Z");
    const assessments = (rows: ApplicationDueItem[]) => rows.filter(({ kind }) => kind === "assessment");

    expect(assessments(listApplicationDue({}, now, opts))).toMatchObject([{ subject: "Your challenge" }]);
    const all = assessments(listApplicationDue({}, now, { ...opts, includeExpired: true }));
    expect(all.filter(({ state }) => state === "expired")).toHaveLength(3);
    expect(all.find(({ subject }) => subject === "Your challenge")).not.toHaveProperty("state");
    // Zero keeps undated invites; a passed deadline still expires.
    expect(assessments(listApplicationDue({ assessmentExpireAfterDays: 0 }, now, opts)).map(({ subject }) => subject).sort())
      .toEqual(["Skills quiz", "Your challenge"]);
    expect(assessments(listApplicationDue({ assessmentExpireAfterDays: 30 }, now, opts))).toHaveLength(2);
  });
});

describe("paging the due list", () => {
  function seedMany(count: number) {
    const opts = { db: temp.db() };
    for (let i = 0; i < count; i++) {
      const gigKey = seed(`g${i}`, `Engineer ${i}`, `Company ${i}`);
      if (i % 3 === 0) {
        saveApplicationDeadline(gigKey, {
          kind: "reply", dueAt: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T00:00Z`, source: "tracker",
          evidence: `row-${i}`, observedAt: "2026-02-01T00:00Z",
        }, opts);
      }
    }
    return opts;
  }

  it("leaves out waiting rows by default and walks every row once with the cursor", () => {
    const opts = seedMany(30);
    const all = listApplicationDue({}, Date.parse("2026-02-10"), { ...opts, includeExpired: true });
    const first = pageApplicationDue(all, { limit: 4 });
    expect(first).toMatchObject({ total: 10, omitted: { waiting: 20, expired: 0 } });
    expect(first.items.map(({ kind }) => kind)).toEqual(["reply", "reply", "reply", "reply"]);

    const seen: ApplicationDueItem[] = [];
    let cursor: string | null = null;
    do {
      const page = pageApplicationDue(all, { limit: 7, cursor, includeWaiting: true });
      expect(page.items.length).toBeLessThanOrEqual(7);
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all);
    expect(() => pageApplicationDue(all, { cursor: "not-a-cursor" })).toThrow(/Invalid cursor/);
  });

  it("keeps a default page under the size cap however large the rows are", () => {
    expect(DUE_PAGE_MAX_CHARS).toBeLessThanOrEqual(40_000);
    const big = (i: number): ApplicationDueItem => ({
      gigKey: `board:${i}`, title: `Engineer ${i}`, company: "Example", stage: "applied", kind: "assessment",
      at: new Date(Date.UTC(2026, 2, 1) + i * 60_000).toISOString(), quiet: false, requestId: `r${i}`,
      evidence: "x".repeat(3000),
    });
    const rows = Array.from({ length: 900 }, (_, i) => big(i));
    const page = pageApplicationDue(rows);
    expect(JSON.stringify(page).length).toBeLessThan(DUE_PAGE_MAX_CHARS);
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.nextCursor).not.toBeNull();
    const next = pageApplicationDue(rows, { cursor: page.nextCursor });
    expect(next.items[0]).toEqual(rows[page.items.length]);
  });

  it("keeps a default page of a large real due list under the size cap", () => {
    const opts = seedMany(300);
    const page = pageApplicationDue(listApplicationDue({}, Date.parse("2026-02-10"), { ...opts, includeExpired: true }));
    expect(page.items).toHaveLength(25);
    expect(JSON.stringify(page).length).toBeLessThan(DUE_PAGE_MAX_CHARS);
  });
});
