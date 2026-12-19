// The daily brief (PANT-1910): ranking, the local-day clock, the action
// list per line, completing an action, and the scheduler's rebuild step.
import { describe, expect, it, vi } from "vitest";

// raiseIssue() sends a desktop notification; never shell out from a test.
vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));
import { addRound } from "../../apply/interview-rounds.js";
import { saveApplicationDeadline } from "../../store/application-due.js";
import { recordApplication, recordApplicationEvent, setApplicationStage } from "../../store/applications.js";
import { raiseIssue } from "../../notify/issues.js";
import { claimNextApplyItem, completeApplyItem, enqueueApplication, getApplyItem } from "../../store/apply-queue.js";
import { ackDailyAction, getDailyBrief, listDailyActionAcks, unackDailyAction } from "../../store/daily-briefs.js";
import { ensureGig, getGig, setStatus } from "../../store/gigs.js";
import { raiseNeedsAnswer, resolveNeedsAnswer } from "../../store/needs-answer.js";
import type { StoredGig } from "../../store/types.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { normalizeClosesAt } from "../../sources/closes-at.js";
import type { Gig } from "../../types.js";
import { rankDailyPicks } from "../brief.js";
import { completeDailyAction } from "../complete.js";
import { readDailyBrief, readDailyBriefs, refreshDueDailyBriefs } from "../index.js";
import { DEFAULT_DAILY_BRIEF_SETTINGS, localDay, localDayStartMs, readDailyConfig, refreshSlot, resolveDailyBriefSettings } from "../settings.js";

const temp = useTempDb("daily-brief");
const NOW = new Date("2026-03-10T15:00:00Z"); // 11:00 in New York (EDT)
const CONFIG = {
  profile: { timezone: "America/New_York" },
  groups: [{ id: "jobs", label: "Job applications" }, { id: "rfps", label: "RFPs" }],
};

function gig(id: string, over: Partial<StoredGig> = {}): StoredGig {
  return {
    key: `board:${id}`, sourceId: "board", externalId: id, title: `Role ${id}`, url: `https://example.test/${id}`,
    status: "new", outcomeReason: null, outcomeNote: null, firstSeen: "2026-03-10T06:00:00.000Z", lastSeen: "2026-03-10T06:00:00.000Z",
    unavailableSince: null, reappearedAt: null, matchedGroupIds: ["jobs"], ...over,
  } as StoredGig;
}

const rank = (gigs: StoredGig[], settings = DEFAULT_DAILY_BRIEF_SETTINGS) =>
  rankDailyPicks({ gigs, groupId: "jobs", settings, nowMs: NOW.getTime(), newSinceMs: Date.parse("2026-03-09T04:00:00Z") });

function seed(id: string, over: Partial<Gig> = {}, firstSeen = "2026-03-10T06:00:00.000Z"): string {
  return ensureGig(
    { sourceId: "board", externalId: id, title: `Role ${id}`, company: "Example Company", url: `https://example.test/${id}`, matchedGroupIds: ["jobs"], ...over },
    { db: temp.db(), now: firstSeen },
  ).key;
}

function apply(key: string, submittedAt: string) {
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt }, { db: temp.db() });
}

describe("ranking", () => {
  it("orders by pay, fit and closing date together, and shows each part", () => {
    const picks = rank([
      gig("low", { rate: { min: 50, unit: "hour" }, matchedGroupScores: { jobs: 0.5 } }),
      gig("high", { rate: { max: 200_000, unit: "year" }, matchedGroupScores: { jobs: 0.5 } }),
      gig("fit", { rate: { min: 50, unit: "hour" }, matchedGroupScores: { jobs: 0.9 } }),
    ]);
    expect(picks.map((p) => p.gigKey)).toEqual(["board:high", "board:fit", "board:low"]);
    expect(picks[0]?.parts).toEqual({ pay: 1, fit: 0.5, closing: 0 });
    expect(picks[2]?.parts.pay).toBeCloseTo(104_000 / 200_000);
  });

  it("shows an employer's locked roles with their waitlisted siblings, and leaves the waitlisted out (#434)", () => {
    const picks = rankDailyPicks({
      gigs: [gig("best", { company: "Coinbase" }), gig("next", { company: "Coinbase" }), gig("solo", { company: "Other" })],
      groupId: "jobs", settings: DEFAULT_DAILY_BRIEF_SETTINGS, nowMs: NOW.getTime(), newSinceMs: Date.parse("2026-03-09T04:00:00Z"),
      companySlots: new Map([
        ["board:best", { slotState: "locked", waitlistedSiblings: 3 }],
        ["board:next", { slotState: "waitlisted", waitlistedSiblings: 3 }],
      ]),
    });
    expect(picks.map((p) => p.gigKey).sort()).toEqual(["board:best", "board:solo"]);
    expect(picks.find((p) => p.gigKey === "board:best")?.companySlotNote).toBe("+3 waitlisted siblings at Coinbase");
    expect(picks.find((p) => p.gigKey === "board:solo")?.companySlotNote).toBeUndefined();
  });

  it("ranks a listing that closes soon above an equal one that does not", () => {
    const same = { rate: { min: 100, unit: "hour" as const }, matchedGroupScores: { jobs: 0.7 } };
    const picks = rank([gig("open", same), gig("later", { ...same, closesAt: "2026-03-20" }), gig("soon", { ...same, closesAt: "2026-03-11T12:00:00.000Z" })]);
    expect(picks.map((p) => p.gigKey)).toEqual(["board:soon", "board:later", "board:open"]);
    expect(picks[2]?.parts.closing).toBe(0);
  });

  it("follows the owner's weights", () => {
    const gigs = [
      gig("pay", { rate: { max: 300_000, unit: "year" }, matchedGroupScores: { jobs: 0.2 } }),
      gig("fit", { rate: { max: 100_000, unit: "year" }, matchedGroupScores: { jobs: 0.95 } }),
    ];
    const fitOnly = resolveDailyBriefSettings({ weights: { pay: 0, fit: 1, closing: 0 } });
    const payOnly = resolveDailyBriefSettings({ weights: { pay: 1, fit: 0, closing: 0 } });
    expect(rank(gigs, fitOnly)[0]?.gigKey).toBe("board:fit");
    expect(rank(gigs, payOnly)[0]?.gigKey).toBe("board:pay");
  });

  it("leaves out what is not a new opportunity for this line", () => {
    const picks = rank([
      gig("ok"),
      gig("applied", { status: "applied" }),
      gig("gone", { unavailableSince: "2026-03-10T07:00:00.000Z" }),
      gig("other-line", { matchedGroupIds: ["rfps"] }),
      gig("red", { matchedGroupTiers: { jobs: "red" } }),
      gig("ai-rejected", { aiFlags: { jobs: { confirmed: false, reason: "not a match" } } }),
      gig("closed", { closesAt: "2026-03-09" }),
      gig("too-old", { firstSeen: "2026-02-20T00:00:00.000Z" }),
    ]);
    expect(picks.map((p) => p.gigKey)).toEqual(["board:ok"]);
  });

  it("lists today's new ones first and fills a short list with recent ones, marked", () => {
    const picks = rank([
      gig("old-great", { firstSeen: "2026-03-06T00:00:00.000Z", rate: { max: 400_000, unit: "year" }, matchedGroupScores: { jobs: 1 } }),
      gig("new-modest", { rate: { max: 90_000, unit: "year" }, matchedGroupScores: { jobs: 0.4 } }),
    ]);
    expect(picks.map((p) => [p.gigKey, p.carriedOver])).toEqual([["board:new-modest", false], ["board:old-great", true]]);
  });

  it("stops at the configured size, ten by default", () => {
    const gigs = Array.from({ length: 14 }, (_, i) => gig(`g${i}`, { matchedGroupScores: { jobs: i / 20 } }));
    expect(rank(gigs)).toHaveLength(10);
    expect(rank(gigs)[0]?.gigKey).toBe("board:g13");
    expect(rank(gigs, resolveDailyBriefSettings({ size: 3 }))).toHaveLength(3);
  });
});

describe("the day clock", () => {
  it("uses the profile's timezone for the day and its start", () => {
    expect(localDay(new Date("2026-03-10T03:30:00Z"), "America/New_York")).toBe("2026-03-09");
    expect(new Date(localDayStartMs("2026-03-10", "America/New_York")).toISOString()).toBe("2026-03-10T04:00:00.000Z");
    // The day the clocks go forward (2026-03-08) still starts at local midnight (EST).
    expect(new Date(localDayStartMs("2026-03-08", "America/New_York")).toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(new Date(localDayStartMs("2026-03-10", "UTC")).toISOString()).toBe("2026-03-10T00:00:00.000Z");
  });

  it("cuts the day into at most four refreshes", () => {
    const slot = (iso: string, n: number) => refreshSlot(new Date(iso), "UTC", n);
    expect([slot("2026-03-10T00:05:00Z", 4), slot("2026-03-10T05:59:00Z", 4), slot("2026-03-10T06:00:00Z", 4), slot("2026-03-10T23:59:00Z", 4)]).toEqual([0, 0, 1, 3]);
    expect(slot("2026-03-10T23:59:00Z", 1)).toBe(0);
    expect(slot("2026-03-10T13:00:00Z", 2)).toBe(1);
    expect(slot("2026-03-10T23:59:00Z", 9)).toBe(3);
  });

  it("falls back to UTC and the defaults on a config with nothing set", () => {
    expect(readDailyConfig({ profile: { timezone: "Not/AZone" }, groups: [{ id: "a" }] })).toMatchObject({
      timezone: "UTC", lines: [{ id: "a", label: "a" }], settings: DEFAULT_DAILY_BRIEF_SETTINGS,
    });
    expect(readDailyConfig(undefined).lines).toEqual([]);
  });
});

describe("closing dates from a source", () => {
  it("keeps a real date and drops anything else", () => {
    expect(normalizeClosesAt("2026-12-31")).toBe("2026-12-31");
    expect(normalizeClosesAt("2026-12-31T17:00:00-05:00")).toBe("2026-12-31T22:00:00.000Z");
    expect(normalizeClosesAt("until filled")).toBeUndefined();
    expect(normalizeClosesAt(undefined)).toBeUndefined();
  });

  it("is stored with the gig", () => {
    const key = seed("closing", { closesAt: "2026-04-01" });
    expect(getGig(key, { db: temp.db() })?.closesAt).toBe("2026-04-01");
  });
});

describe("the scheduler's rebuild", () => {
  it("builds each line once, then again only when a new part of the day starts", () => {
    const opts = { db: temp.db() };
    seed("a");
    expect(refreshDueDailyBriefs(CONFIG, { ...opts, now: new Date("2026-03-10T04:01:00Z") })).toEqual(["jobs", "rfps"]);
    seed("b");
    // Still the first quarter of the New York day: nothing is rebuilt.
    expect(refreshDueDailyBriefs(CONFIG, { ...opts, now: new Date("2026-03-10T09:59:00Z") })).toEqual([]);
    expect(getDailyBrief<{ gigKey: string }[]>("2026-03-10", "jobs", opts)?.content.map((p) => p.gigKey)).toEqual(["board:a"]);
    // 06:00 local: the second build of the day picks up the new gig.
    expect(refreshDueDailyBriefs(CONFIG, { ...opts, now: new Date("2026-03-10T10:00:00Z") })).toEqual(["jobs", "rfps"]);
    expect(getDailyBrief<{ gigKey: string }[]>("2026-03-10", "jobs", opts)).toMatchObject({ slot: 1, builtAt: "2026-03-10T10:00:00.000Z" });
    expect(getDailyBrief<{ gigKey: string }[]>("2026-03-10", "jobs", opts)?.content).toHaveLength(2);

    const builds = ["04:00", "10:00", "16:00", "22:00"].flatMap((_, i) => {
      const hours = Array.from({ length: 6 }, (__, h) => new Date(Date.parse("2026-03-11T04:00:00Z") + (i * 6 + h) * 3_600_000));
      return hours.map((now) => refreshDueDailyBriefs(CONFIG, { ...opts, now }).length);
    });
    expect(builds.filter((n) => n > 0)).toHaveLength(4);
  });

  it("honours a lower refresh count", () => {
    const opts = { db: temp.db() };
    const once = { ...CONFIG, dailyBrief: { refreshesPerDay: 1 } };
    expect(refreshDueDailyBriefs(once, { ...opts, now: new Date("2026-03-10T04:01:00Z") })).toHaveLength(2);
    expect(refreshDueDailyBriefs(once, { ...opts, now: new Date("2026-03-11T03:59:00Z") })).toEqual([]);
  });
});

describe("reading a line's brief", () => {
  it("returns nothing for a group that is not configured", () => {
    expect(readDailyBrief(CONFIG, "nope", { db: temp.db(), now: NOW })).toBeUndefined();
    expect(readDailyBriefs(CONFIG, { db: temp.db(), now: NOW }).map((b) => b.line.label)).toEqual(["Job applications", "RFPs"]);
  });

  it("ranks for the read without storing when the scheduler has not run", () => {
    const opts = { db: temp.db(), now: NOW };
    seed("a");
    const brief = readDailyBrief(CONFIG, "jobs", opts);
    expect(brief).toMatchObject({ stored: false, localDay: "2026-03-10", top: [{ gigKey: "board:a", currentStatus: "new", unavailable: false }] });
    expect(getDailyBrief("2026-03-10", "jobs", { db: temp.db() })).toBeUndefined();
  });

  it("keeps the stored list and shows where each gig stands now", () => {
    const opts = { db: temp.db(), now: NOW };
    const key = seed("a");
    refreshDueDailyBriefs(CONFIG, opts);
    setStatus(key, "applied", { db: temp.db() });
    expect(readDailyBrief(CONFIG, "jobs", opts)).toMatchObject({ stored: true, top: [{ gigKey: key, currentStatus: "applied" }] });
  });

  it("lists each kind of action on the line its gig belongs to", () => {
    const db = temp.db();
    const opts = { db, now: NOW };
    const jobsKey = seed("jobs-q");
    const rfpKey = seed("rfp-q", { matchedGroupIds: ["rfps"] });
    const stray = seed("stray", { matchedGroupIds: ["removed-group"] });
    raiseNeedsAnswer({ question: "Do you need sponsorship?", kind: "select", options: ["Yes", "No"], gigKey: jobsKey, platform: "greenhouse" }, { db });
    raiseNeedsAnswer({ question: "What is your bonding capacity?", kind: "text", gigKey: rfpKey, platform: "portal" }, { db });
    raiseNeedsAnswer({ question: "Years of experience?", kind: "text", gigKey: stray, platform: "lever" }, { db });

    for (const [key, status] of [[seed("captcha"), "needs-human"], [seed("filled"), "filled"]] as const) {
      enqueueApplication({ gigKey: key, platform: "greenhouse", url: `https://example.test/apply/${key}`, role: "Role", company: "Example Company" }, { db });
      const claimed = claimNextApplyItem({ lane: "t" }, { db });
      completeApplyItem(claimed!.id, { status, note: "stopped" }, { db });
    }

    const interview = seed("interview");
    apply(interview, "2026-03-01T00:00:00Z");
    saveApplicationDeadline(interview, { kind: "scheduled", dueAt: "2026-03-12T15:00:00Z", source: "mail", evidence: "x", observedAt: "2026-03-09T00:00:00Z" }, { db });
    const overdue = seed("overdue");
    apply(overdue, "2026-03-01T00:00:00Z");
    saveApplicationDeadline(overdue, { kind: "reply", dueAt: "2026-03-09T15:00:00Z", source: "mail", evidence: "x", observedAt: "2026-03-08T00:00:00Z" }, { db });
    const quiet = seed("quiet");
    apply(quiet, "2026-02-20T00:00:00Z");
    const fresh = seed("fresh");
    apply(fresh, "2026-03-09T12:00:00Z");

    const jobs = readDailyBrief(CONFIG, "jobs", opts)!;
    expect(jobs.actions.map((a) => [a.kind, a.gigKey, a.overdue])).toEqual([
      ["deadline", overdue, true],
      ["follow-up", quiet, true],
      ["interview", interview, false],
      ["verification", "board:captcha", false],
      ["question", jobsKey, false],
      ["question", stray, false],
      ["unsent", "board:filled", false],
    ]);
    expect(jobs.actions.find((a) => a.kind === "question")?.question).toMatchObject({ options: ["Yes", "No"], waiting: 1, reused: true });
    expect(jobs.actions.find((a) => a.kind === "verification")).toMatchObject({ url: "https://example.test/apply/board:captcha", ackable: false });

    const rfps = readDailyBrief(CONFIG, "rfps", opts)!;
    expect(rfps.actions.map((a) => [a.kind, a.gigKey])).toEqual([["question", rfpKey]]);
  });

  it("drops an action once it is answered, ticked off or followed up, and brings it back on a new deadline", () => {
    const db = temp.db();
    const opts = { db, now: NOW };
    const key = seed("a");
    apply(key, "2026-02-20T00:00:00Z");
    const question = raiseNeedsAnswer({ question: "Notice period?", kind: "text", gigKey: key, platform: "lever" }, { db }).item;
    const kinds = () => readDailyBrief(CONFIG, "jobs", opts)!.actions.map((a) => a.kind);
    expect(kinds()).toEqual(["follow-up", "question"]);

    resolveNeedsAnswer(question.id, { answerTopic: "notice" }, { db });
    recordApplicationEvent(key, "followed up", { source: "manual", at: NOW.toISOString() }, { db });
    expect(kinds()).toEqual([]);

    saveApplicationDeadline(key, { kind: "reply", dueAt: "2026-03-11T15:00:00Z", source: "mail", evidence: "x", observedAt: "2026-03-10T00:00:00Z" }, { db });
    const [deadline] = readDailyBrief(CONFIG, "jobs", opts)!.actions;
    expect(deadline).toMatchObject({ kind: "deadline", ackable: true, overdue: false });
    ackDailyAction(deadline!.key, { db, now: NOW.toISOString() });
    ackDailyAction(deadline!.key, { db, now: "2026-03-11T00:00:00.000Z" });
    expect(listDailyActionAcks({ db }).get(deadline!.key)).toBe(NOW.toISOString());
    expect(kinds()).toEqual([]);

    saveApplicationDeadline(key, { kind: "reply", dueAt: "2026-03-13T15:00:00Z", source: "mail", evidence: "y", observedAt: "2026-03-10T12:00:00Z" }, { db });
    expect(kinds()).toEqual(["deadline"]);
    unackDailyAction(deadline!.key, { db });
    expect(listDailyActionAcks({ db }).size).toBe(0);
  });

  it("reports what was sent, answered and rejected since the start of yesterday", () => {
    const db = temp.db();
    const sent = seed("sent");
    apply(sent, "2026-03-09T14:00:00Z");
    const older = seed("older");
    apply(older, "2026-03-01T00:00:00Z");
    setApplicationStage(older, "interview", { source: "mail", at: "2026-03-10T09:00:00Z" }, { db });
    const rejected = seed("rejected");
    apply(rejected, "2026-03-02T00:00:00Z");
    setApplicationStage(rejected, "rejected", { source: "mail", at: "2026-03-09T20:00:00Z" }, { db });
    const before = seed("before");
    apply(before, "2026-03-02T00:00:00Z");
    setApplicationStage(before, "rejected", { source: "mail", at: "2026-03-08T20:00:00Z" }, { db });
    const otherLine = seed("other", { matchedGroupIds: ["rfps"] });
    apply(otherLine, "2026-03-10T01:00:00Z");

    const { activity } = readDailyBrief(CONFIG, "jobs", { db, now: NOW })!;
    expect(activity.since).toBe("2026-03-09T04:00:00.000Z");
    expect(activity.sent.map((e) => e.gigKey)).toEqual([sent]);
    expect(activity.replies).toMatchObject([{ gigKey: older, stage: "interview" }]);
    expect(activity.rejections.map((e) => e.gigKey)).toEqual([rejected]);
    expect(readDailyBrief(CONFIG, "rfps", { db, now: NOW })!.activity.sent.map((e) => e.gigKey)).toEqual([otherLine]);
  });
});

describe("completing an action in place", () => {
  const actions = (db = temp.db()) => readDailyBrief(CONFIG, "jobs", { db, now: NOW })!.actions;

  it("answers a question: saved to answer memory, and the waiting application goes back in the queue", () => {
    const db = temp.db();
    const key = seed("a");
    enqueueApplication({ gigKey: key, platform: "greenhouse", url: "https://example.test/apply/a", role: "Role a", company: "Example Company" }, { db });
    const claimed = claimNextApplyItem({ lane: "t" }, { db })!;
    const { item } = raiseNeedsAnswer({ question: "Do you need sponsorship?", kind: "select", options: ["Yes", "No"], gigKey: key, platform: "greenhouse" }, { db });
    completeApplyItem(claimed.id, { status: "needs-answer", note: "waiting" }, { db });
    expect(actions().map((a) => a.kind)).toEqual(["question"]);

    expect(() => completeDailyAction({ do: "answer", questionId: item.id, answer: "  " }, { db })).toThrow(/Type an answer/);
    completeDailyAction({ do: "answer", questionId: item.id, answer: "No" }, { db });
    expect(actions()).toEqual([]);
    expect(getApplyItem(claimed.id, { db })?.state).toBe("queued");
  });

  it("dismisses a question, records a parked form as sent, resumes a cleared one and requeues another", () => {
    const db = temp.db();
    const { item } = raiseNeedsAnswer({ question: "Favourite colour?", kind: "text", gigKey: seed("q"), platform: "lever" }, { db });
    const ids: Record<string, number> = {};
    for (const [id, status] of [["sent", "filled"], ["cleared", "needs-human"], ["again", "filled"]] as const) {
      enqueueApplication({ gigKey: seed(id), platform: "greenhouse", url: `https://example.test/apply/${id}`, role: `Role ${id}`, company: "Example Company" }, { db });
      ids[id] = claimNextApplyItem({ lane: "t" }, { db })!.id;
      completeApplyItem(ids[id]!, { status, note: "stopped" }, { db });
    }
    expect(actions().map((a) => a.kind).sort()).toEqual(["question", "unsent", "unsent", "verification"]);

    completeDailyAction({ do: "dismiss-question", questionId: item.id }, { db });
    completeDailyAction({ do: "mark-sent", applyQueueId: ids.sent! }, { db, now: NOW.toISOString() });
    completeDailyAction({ do: "cleared", applyQueueId: ids.cleared! }, { db });
    completeDailyAction({ do: "requeue", applyQueueId: ids.again! }, { db });
    expect(actions()).toEqual([]);
    expect(getGig("board:sent", { db })?.status).toBe("applied");
    expect(getApplyItem(ids.cleared!, { db })?.state).toBe("queued");
    expect(getApplyItem(ids.again!, { db })?.state).toBe("queued");
    // A form that is not stopped on a challenge cannot be "cleared".
    expect(() => completeDailyAction({ do: "cleared", applyQueueId: ids.again! }, { db })).toThrow();
  });

  it("records a follow-up, ticks off a deadline and resolves a verification issue", async () => {
    const db = temp.db();
    const quiet = seed("quiet");
    apply(quiet, "2026-02-20T00:00:00Z");
    const due = seed("due");
    apply(due, "2026-03-01T00:00:00Z");
    saveApplicationDeadline(due, { kind: "reply", dueAt: "2026-03-11T15:00:00Z", source: "mail", evidence: "x", observedAt: "2026-03-10T00:00:00Z" }, { db });
    const issueId = await raiseIssue({ severity: "warning", source: "board", title: "board needs human verification", message: "Open the page and clear the check.", context: { sourceId: "board", blockedUrl: "https://example.test/check" } }, { db });
    const open = actions();
    expect(open.map((a) => a.kind)).toEqual(["follow-up", "deadline", "verification"]);
    expect(open[2]).toMatchObject({ issueId, url: "https://example.test/check" });

    completeDailyAction({ do: "followed-up", gigKey: quiet }, { db, now: NOW.toISOString() });
    completeDailyAction({ do: "done", actionKey: open[1]!.key }, { db, now: NOW.toISOString() });
    completeDailyAction({ do: "resolve-issue", issueId }, { db });
    expect(actions()).toEqual([]);
    expect(() => completeDailyAction({ do: "done", actionKey: "" }, { db })).toThrow();
  });
});

it("links daily interview and assessment actions to the matching round or the workspace", () => {
  const db = temp.db();
  const key = seed("scheduled-rounds");
  const legacy = seed("deadline-only");
  const start = "2026-03-12T15:00:00.000Z";
  const assessmentDue = "2026-03-14T15:00:00.000Z";
  apply(key, "2026-03-01T12:00:00.000Z");
  apply(legacy, "2026-03-01T12:00:00.000Z");
  const { round: interview } = addRound(key, {
    type: "technical", startsAt: start, timeZone: "UTC", link: "https://example.test/meeting",
  }, {}, { db });
  const { round: assessment } = addRound(key, {
    type: "assessment", evidence: "mail:assessment-message",
  }, { source: "mail" }, { db });
  const observedAt = NOW.toISOString();
  saveApplicationDeadline(key, { kind: "scheduled", dueAt: start, source: "tracker", evidence: "tracker", observedAt }, { db });
  saveApplicationDeadline(key, {
    kind: "assessment", dueAt: assessmentDue, source: "mail",
    evidence: JSON.stringify(["candidate@example.test", "assessment-message"]), observedAt,
  }, { db });
  saveApplicationDeadline(legacy, { kind: "assessment", dueAt: assessmentDue, source: "tracker", evidence: "tracker", observedAt }, { db });

  const actions = readDailyBrief(CONFIG, "jobs", { db, now: NOW })!.actions;
  const steps = actions.filter((action) => action.prep);
  expect(steps).toHaveLength(3);
  expect(steps).toEqual(expect.arrayContaining([
    expect.objectContaining({
      gigKey: key, kind: "interview", url: "https://example.test/meeting",
      prep: expect.objectContaining({ href: `/gigs/board%3Ascheduled-rounds/interview/notes/${interview.id}`, missing: true }),
    }),
    expect.objectContaining({
      gigKey: key, title: "Assessment due",
      prep: expect.objectContaining({ href: `/gigs/board%3Ascheduled-rounds/interview/notes/${assessment.id}`, missing: true }),
    }),
    expect.objectContaining({ gigKey: legacy, prep: { href: "/gigs/board%3Adeadline-only/interview", missing: true } }),
  ]));
});
