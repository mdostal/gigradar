import { describe, expect, it } from "vitest";
import { addRound } from "../../apply/interview-rounds.js";
import { recordApplication, recordScan } from "../../store/index.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { deliverNotifications, type DeliveryConfig } from "../deliver.js";
import type { DesktopNotification } from "../desktop.js";
import { listNotificationEvents, recordNotificationEvent } from "../events.js";
import { persistIssue, resolveIssue } from "../issues.js";
import { needsAnswerNotice, sentUnrecordedNotice } from "../application.js";
import type { NotificationKind } from "../policy.js";

const temp = useTempDb("deliver");
const at = (clock: string, day = 1) => `2026-12-0${day}T${clock}:00.000Z`;
const tick = (now: string, config: DeliveryConfig = {}, timeZone = "UTC", send = async (_: DesktopNotification) => {}) =>
  deliverNotifications(config, { db: temp.db(), now: new Date(now), timeZone, send });
const event = (key: string, kind: NotificationKind, now: string, title = key) => recordNotificationEvent({ key, kind, title, body: "Why." }, { db: temp.db(), now });
const outcomes = () => Object.fromEntries(listNotificationEvents({ db: temp.db() }).map((e) => [e.title, e.reason ? `${e.outcome}: ${e.reason}` : e.outcome]));

let threads = 0;
function thread(sender: string, received: string, more: { category?: string; triage?: string } = {}): number {
  const n = ++threads;
  return Number(temp.db().prepare(`INSERT INTO unified_inbox_threads
    (source, account_id, external_thread_id, sender, subject, category, urgency, triage, deep_link, last_message_at, last_inbound_at, first_seen_at, updated_at)
    VALUES ('mail', 'me', ?, ?, 'Platform Lead', ?, 'normal', ?, 'https://example.test', ?, ?, ?, ?)`)
    .run(`t${n}`, sender, more.category ?? "direct-message", more.triage ?? "needs-action", received, received, received, received).lastInsertRowid);
}

describe("delivery (PANT-4782)", () => {
  it("each popup says what happened, why it matters, and has one action on the right page", async () => {
    recordNotificationEvent({ ...needsAnswerNotice("board:1", "Platform Lead at Northwind", "It asks for your notice period. Only you know it.", { db: temp.db() }), key: "needs" }, { db: temp.db(), now: at("10:00") });
    expect(await tick(at("10:01"))).toEqual([{
      title: "Your application needs you: Platform Lead at Northwind", body: "It asks for your notice period. Only you know it.",
      action: { label: "Finish it", url: "http://127.0.0.1:3000/apply" },
    }]);
    expect(await tick(at("10:02"))).toEqual([]);
  });

  it("several of one kind at once are one popup", async () => {
    for (const name of ["A", "B", "C", "D"]) event(name, "needs-answer", at("10:00"));
    expect(await tick(at("10:01"))).toMatchObject([{ title: "4 applications need you", body: "A, B and 2 more. They wait until you answer.", action: { label: "Open applications to finish" } }]);
  });

  it("on, summary only and off do what they say", async () => {
    await tick(at("09:30"));
    event("shown", "problem", at("10:00")); event("later", "reply", at("10:00")); event("never", "interview", at("10:00"));
    const config: DeliveryConfig = { notify: { kinds: { problem: "on", reply: "summary", interview: "off" } } };
    expect((await tick(at("10:01"), config)).map((n) => n.title)).toEqual(["shown"]);
    expect((await tick(at("09:02", 2), config)).map((n) => n.body)).toEqual(["later"]);
    expect(outcomes()).toEqual({ shown: "popup", later: "summary", never: "off" });
  });

  it("quiet hours, in the person's own time zone, hold everything but a call", async () => {
    event("reply at night", "reply", at("04:00")); event("call at night", "call-soon", at("04:00"));
    expect((await tick(at("04:00"), {}, "America/Chicago")).map((n) => n.title)).toEqual(["call at night"]); // 22:00
    expect((await tick(at("15:02"), {}, "America/Chicago")).map((n) => n.body)).toEqual(["reply at night"]); // 09:02
    event("second call", "call-soon", at("04:30", 2));
    expect(await tick(at("04:30", 2), { notify: { callsInQuietHours: false } }, "America/Chicago")).toEqual([]);
  });

  it("past the daily maximum popups wait for the summary, the most urgent kinds first; the count starts again the next day", async () => {
    await tick(at("09:02"));
    const config: DeliveryConfig = { notify: { maxPerDay: 1 } };
    event("board", "signed-out", at("10:00")); event("interview", "interview", at("10:00"));
    expect((await tick(at("10:00"), config)).map((n) => n.title)).toEqual(["interview"]);
    event("call", "call-soon", at("11:00"));
    expect((await tick(at("11:00"), config)).map((n) => n.title)).toEqual(["call"]);
    expect(outcomes()).toMatchObject({ board: "summary: daily-maximum" });
    event("tomorrow", "reply", at("08:30", 2));
    expect((await tick(at("08:30", 2), config)).map((n) => n.title)).toEqual(["tomorrow"]);
  });

  it("the summary is one a day, only when it holds something, and counts repeats in one line", async () => {
    expect(await tick(at("09:02"))).toEqual([]);
    for (const n of [1, 2, 3]) event(`same${n}`, "problem", at("10:00"), "Auto-draft failed");
    event("follow", "follow-up", at("10:00"), "2 follow-ups");
    expect(await tick(at("12:00"))).toEqual([]);
    expect(await tick(at("08:59", 2))).toEqual([]);
    expect(await tick(at("09:02", 2))).toEqual([{
      title: "Your daily summary", body: "2 follow-ups · Auto-draft failed (3 times)",
      action: { label: "Read it", url: "http://127.0.0.1:3000/settings/notifications#recent" },
    }]);
    expect(await tick(at("09:03", 2))).toEqual([]);
    expect(await tick(at("09:02", 3))).toEqual([]);
  });

  it("does not tell what was settled before it could be told", async () => {
    const { id } = persistIssue({ severity: "warning", source: "x", title: "Broken", message: "m", notify: { kind: "problem", title: "Broken", body: "" } }, { db: temp.db(), now: at("10:00") });
    await tick(at("10:01"));
    resolveIssue(id, { db: temp.db(), now: at("11:00") });
    expect(await tick(at("09:02", 2))).toEqual([]);
  });

  it("a reply from a person pops up once; history, automated mail and handled threads do not", async () => {
    thread("Old Friend <old@northwind.example>", at("08:00"));
    expect(await tick(at("10:00"))).toEqual([]);
    const id = thread("Dana Reyes <dana@northwind.example>", at("10:05"));
    thread("Example Board <no-reply@board.example>", at("10:05"));
    thread("Robin Vale <robin@northwind.example>", at("10:05"), { triage: "done" });
    thread("Kim Hart <kim@northwind.example>", at("10:05"), { category: "status-update" });
    expect(await tick(at("10:06"))).toEqual([{
      title: "Dana Reyes wrote to you", body: "About Platform Lead. They are waiting for your answer.",
      action: { label: "Open the inbox", url: "http://127.0.0.1:3000/inbox" },
    }]);
    expect(await tick(at("10:07"))).toEqual([]);
    temp.db().prepare("UPDATE unified_inbox_threads SET last_inbound_at = ? WHERE id = ?").run(at("12:00"), id);
    expect(await tick(at("12:01"))).toHaveLength(1);
  });

  it("a line recorded by a job that runs at the summary time is in the same day's summary", async () => {
    await tick(at("09:02"));
    expect(await tick(at("09:00", 2))).toEqual([]);
    event("follow", "follow-up", at("09:00", 2), "2 follow-ups");
    expect(await tick(at("09:02", 2))).toMatchObject([{ body: "2 follow-ups" }]);
  });

  describe("the next stop on the same application", () => {
    const CHECK = "It stopped at a check that only a person can pass.";
    const attempt = (started: string, finished: string | null, status = "needs-human", lane = "loop") => temp.db().prepare(
      "INSERT INTO apply_attempts (gig_key, platform, lane, status, started_at, finished_at) VALUES ('board:1', 'p', ?, ?, ?, ?)").run(lane, finished ? status : "running", started, finished);
    const report = (observed: string, status = "blocked") => temp.db().prepare(
      "INSERT INTO apply_browser_reports (report_id, platform, gig_key, observed_at, status, reason) VALUES (?, 'p', 'board:1', ?, ?, 'captcha')").run(observed, observed, status);
    const raise = (now: string, body: string, title: string, stoppingNow: boolean) => persistIssue({
      severity: "error", source: "apply:board:1", title, message: body,
      notify: needsAnswerNotice("board:1", "Platform Lead", body, { db: temp.db(), stoppingNow }),
    }, { db: temp.db(), now }).id;
    /** The apply loop stops: its own attempt is still running when it raises. */
    const stop = (now: string, body = "Choose which resume to send with it.", title = body) => raise(now, body, title, true);
    /** The five-minute sweep finds the application still stuck. */
    const sweep = (now: string, body = CHECK) => raise(now, body, "Application stuck", false);

    it("is told after a retry, though the first issue was left open", async () => {
      attempt(at("10:00"), at("10:01"));
      stop(at("10:01"));
      expect(await tick(at("10:01"))).toHaveLength(1);
      attempt(at("13:59"), null);
      stop(at("14:00"), "The form stopped on a captcha.");
      expect(await tick(at("14:00"))).toMatchObject([{ body: "The form stopped on a captcha." }]);
      attempt(at("15:59"), null);
      stop(at("16:00"), "The form stopped on a captcha."); // the same issue, still open
      expect(await tick(at("16:00"))).toHaveLength(1);
      expect(await tick(at("16:01"))).toEqual([]);
    });

    it("loop and sweep reporting one stop are one popup, and a retry still running is not a stop", async () => {
      attempt(at("10:00"), at("10:02"));
      stop(at("10:01"));
      sweep(at("10:05"));
      expect(await tick(at("10:06"))).toHaveLength(1);
      attempt(at("11:00"), null);
      sweep(at("11:05"));
      expect(await tick(at("11:06"))).toEqual([]);
    });

    it("resolving the issue of an application that is still stuck does not bring the popup back", async () => {
      report(at("10:00"));
      const id = sweep(at("10:00"));
      expect(await tick(at("10:01"))).toHaveLength(1);
      resolveIssue(id, { db: temp.db(), now: at("10:10") });
      sweep(at("10:15"));
      expect(await tick(at("10:16"))).toEqual([]);
    });

    it("an agent's next report is told when it says something else or the person had acted, not when it repeats itself", async () => {
      report(at("10:00"));
      sweep(at("10:00"));
      expect(await tick(at("10:01"))).toHaveLength(1);
      report(at("11:00"));
      attempt(at("11:00"), at("11:00"), "needs-answer", "browser-agent");
      sweep(at("11:00"));
      expect(await tick(at("11:01"))).toEqual([]);
      report(at("12:00"), "needs-answer");
      sweep(at("12:00"), "It asks something only you can answer.");
      expect(await tick(at("12:01"))).toMatchObject([{ body: "It asks something only you can answer." }]);
      temp.db().prepare(`INSERT INTO needs_answer (id, question_key, question, kind, status, created_at, answered_at)
        VALUES (1, 'q', 'Notice period', 'text', 'answered', ?, ?)`).run(at("12:00"), at("12:30"));
      temp.db().prepare("INSERT INTO needs_answer_gigs VALUES (1, 'board:1', 'p')").run();
      report(at("13:00"), "needs-answer");
      sweep(at("13:00"), "It asks something only you can answer.");
      expect(await tick(at("13:01"))).toHaveLength(1);
      sweep(at("13:05"), "It asks something only you can answer.");
      expect(await tick(at("13:06"))).toEqual([]);
    });

    it("is told when an agent is blocked after the person cleared it, not when an agent takes it up", async () => {
      const work = (actor: string, now: string) => temp.db().prepare(`INSERT OR REPLACE INTO stuck_work (gig_key, episode_started_at, state, blocker_json, actor, history_json, updated_at)
        VALUES ('board:1', ?, 'reopened', '{}', ?, '[]', ?)`).run(at("10:00"), actor, now);
      sweep(at("10:00"));
      expect(await tick(at("10:01"))).toHaveLength(1);
      work("agent", at("10:30"));
      sweep(at("10:35"));
      expect(await tick(at("10:36"))).toEqual([]);
      work("system", at("11:00"));
      sweep(at("11:00"));
      expect(await tick(at("11:01"))).toHaveLength(1);
    });

    it("is told in the morning when the first was settled overnight", async () => {
      await tick(at("09:02"));
      const first = stop(at("23:00"));
      await tick(at("23:01"));
      resolveIssue(first, { db: temp.db(), now: at("23:30") });
      await tick(at("23:31"));
      stop(at("23:40"));
      expect(await tick(at("08:30", 2))).toMatchObject([{ title: "Your application needs you: Platform Lead" }]);
    });

    it("an application that was sent but not recorded is told, whatever stopped before it", async () => {
      stop(at("10:00"));
      expect(await tick(at("10:01"))).toHaveLength(1);
      persistIssue({ severity: "error", source: "apply", title: "Sent", message: "m",
        notify: sentUnrecordedNotice("board:1", "Platform Lead") }, { db: temp.db(), now: at("10:30") });
      expect(await tick(at("10:31"))).toMatchObject([{ body: "It was sent, but gigradar could not record that. Mark it as sent." }]);
    });
  });

  it("a summary set for the last minute before quiet hours is sent then, once", async () => {
    const config: DeliveryConfig = { notify: { summaryTime: "21:59", quietHours: { enabled: true, start: "22:00", end: "08:00" } } };
    await tick(at("20:00"), config);
    event("later", "problem", at("20:01"));
    expect(await tick(at("21:58"), config)).toEqual([]);
    expect(await tick(at("21:59"), config)).toHaveLength(1);
    expect(await tick(at("22:00"), config)).toEqual([]);
    expect(await tick(at("08:01", 2), config)).toEqual([]);
  });

  it("a mail that brought an invite is told once, and the person's next message still pops up", async () => {
    await tick(at("09:30"));
    const id = thread("Dana Reyes <dana@northwind.example>", at("10:00"), { category: "interview-scheduling" });
    temp.db().prepare("UPDATE unified_inbox_threads SET gig_key = 'b:1' WHERE id = ?").run(id);
    recordNotificationEvent({ key: "invite", kind: "interview", title: "Interview", body: "", page: "/gigs/b%3A1/interview" }, { db: temp.db(), now: at("10:01") });
    expect((await tick(at("10:02"))).map((n) => n.title)).toEqual(["Interview"]);
    temp.db().prepare("UPDATE unified_inbox_threads SET last_inbound_at = ? WHERE id = ?").run(at("13:00"), id);
    expect((await tick(at("13:01"))).map((n) => n.title)).toEqual(["Dana Reyes wrote to you"]);
  });

  it("a reply first seen days late, after the mailbox was down, is still told", async () => {
    await tick(at("09:30"));
    thread("Dana Reyes <dana@northwind.example>", at("10:00"));
    expect(await tick(at("12:00", 6))).toMatchObject([{ title: "Dana Reyes wrote to you" }]);
  });

  it("a call pops up once, shortly before it starts, and opens its notes", async () => {
    const db = temp.db();
    recordScan([{ sourceId: "b", isFullScan: false, gigs: [{ sourceId: "b", externalId: "1", title: "Platform Lead", company: "Northwind", url: "https://northwind.example/1" }] }], { db });
    recordApplication({ gigKey: "b:1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at("08:00") }, { db, learnedFrom: "manual" });
    addRound("b:1", { type: "recruiter", startsAt: at("15:00"), timeZone: "UTC" }, {}, { db, now: at("09:00") });
    expect(await tick(at("14:30"))).toEqual([]);
    expect(await tick(at("14:45"))).toMatchObject([{ title: "Northwind: call in 15 minutes", action: { label: "Open interview notes", url: "http://127.0.0.1:3000/gigs/b%3A1/interview" } }]);
    expect(await tick(at("14:46"))).toEqual([]);
  });

  it("is claimed before it is sent, so a failed send is never repeated", async () => {
    event("once", "reply", at("10:00"));
    await expect(tick(at("10:00"), {}, "UTC", async () => { throw new Error("no display"); })).rejects.toThrow("no display");
    expect(await tick(at("10:01"))).toEqual([]);
  });
});

describe("event keys", () => {
  it("one happening is recorded once, or again after the days it allows", () => {
    const opts = (now: string) => ({ db: temp.db(), now });
    const input = { key: "k", kind: "problem" as const, title: "T", body: "B" };
    expect(recordNotificationEvent(input, opts(at("10:00")))).toBe(true);
    expect(recordNotificationEvent(input, opts(at("10:00", 9)))).toBe(false);
    expect(recordNotificationEvent({ ...input, repeatAfterDays: 9 }, opts(at("09:00", 9)))).toBe(false);
    expect(recordNotificationEvent({ ...input, repeatAfterDays: 1 }, opts(at("10:00", 2)))).toBe(true);
  });
});
