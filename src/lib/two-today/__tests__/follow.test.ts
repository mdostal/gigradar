import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import { recordInteraction } from "../../store/people.js";
import { FakeCardea, sampleEvents } from "../../cardea/__tests__/fake-cardea.js";
import { recordPlatformInboxSweep } from "../../store/unified-inbox.js";
import { addHold, getRequest, setOutsideRequests } from "../../store/two-today.js";
import { contactCheck } from "../check.js";
import { approveRequest, approveWelcome, followUps, pickToday, readyToSend, recordAccepted, conversation, recordLater, recordNo, recordReplied, recordResult, recordSent, waitsForAnswer, withdrawApproval } from "../flow.js";
import { results } from "../results.js";
import { requireRoom, weeklyRoom } from "../room.js";
import { addWorkingDays, welcomeDueAt } from "../working-days.js";
import { context, event, person, THURSDAY, ZONE } from "./fixture.js";

type Ctx = ReturnType<typeof context>;
const at = (ctx: Ctx, now: string): Ctx => ({ ...ctx, now });

function sent(ctx: Ctx = context()) {
  const personId = person(ctx, "Ana One", "CTO", "Acme");
  event(ctx, "Acme");
  const request = pickToday(ctx).picked[0]!;
  approveRequest(request.id, request.note, ctx);
  recordSent(request.id, { text: request.note }, ctx);
  return { ctx, personId, id: request.id, note: request.note };
}

describe("approval of the exact text", () => {
  it("lets nothing out before, and only that text after", () => {
    const ctx = context();
    person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    const { id, note } = pickToday(ctx).picked[0]!;
    expect(readyToSend(id, ctx)).toMatchObject({ maySend: false, text: null });
    expect(() => recordSent(id, { text: note }, ctx)).toThrow("Nothing is approved");
    approveRequest(id, "Hi Ana, my own words.", ctx);
    expect(readyToSend(id, ctx)).toEqual({ maySend: true, text: "Hi Ana, my own words.", why: null });
    expect(() => recordSent(id, { text: note }, ctx)).toThrow("not the approved text");
    withdrawApproval(id, ctx);
    expect(readyToSend(id, ctx).maySend).toBe(false);
  });

  it("refuses a gap, a text that is too long, and a second approval", () => {
    const ctx = context();
    person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    const { id } = pickToday(ctx).picked[0]!;
    expect(() => approveRequest(id, "Hi [[name]]", ctx)).toThrow("gap");
    expect(() => approveRequest(id, "x".repeat(201), ctx)).toThrow("at most 200");
    approveRequest(id, "", ctx);
    expect(getRequest(id, ctx)).toMatchObject({ variant: "no note", approvedText: "" });
    expect(() => approveRequest(id, "again", ctx)).toThrow("moved on");
  });

  it("checks again at the moment of sending", () => {
    const ctx = context();
    const personId = person(ctx, "Ana One", "CTO", "Acme");
    event(ctx, "Acme");
    const { id, note } = pickToday(ctx).picked[0]!;
    approveRequest(id, note, ctx);
    addHold({ personId, kind: "taken", holder: "dev-tool" }, ctx);
    expect(readyToSend(id, ctx)).toMatchObject({ maySend: false, why: "dev-tool already writes to them." });
  });
});

describe("after their yes", () => {
  it("a yes on Thursday gives one welcome draft on Monday, also after a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "two-today-"));
    try {
      const file = join(dir, "db.sqlite");
      const first = sent(context({}, openIsolatedDb(file)));
      recordAccepted(first.id, {}, first.ctx);
      expect(getRequest(first.id, first.ctx)!.welcomeDueAt).toBe("2026-01-12T14:00:00.000Z");
      for (const now of ["2026-01-09T20:00:00.000Z", "2026-01-10T15:00:00.000Z", "2026-01-11T15:00:00.000Z", "2026-01-12T13:59:00.000Z"]) expect(followUps(at(first.ctx, now)).welcomes).toEqual([]);
      first.ctx.db.close();
      const second = context({}, openIsolatedDb(file), "2026-01-12T14:00:00.000Z");
      expect(followUps(second).welcomes).toEqual([first.id]);
      const { welcome, status } = getRequest(first.id, second)!;
      expect(status).toBe("welcome-ready");
      expect(welcome).toContain("Thanks for connecting.");
      expect(welcome).toContain("Acme launches a new checkout");
      expect(welcome).toContain("moving a payment system without downtime");
      expect(welcome).toContain("glad to introduce somebody else");
      expect(followUps(second).welcomes).toEqual([]);
      second.db.close();
      const third = context({}, openIsolatedDb(file), "2026-01-13T14:00:00.000Z");
      expect(followUps(third).welcomes).toEqual([]);
      third.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips holidays, and waits for a working day when it was off", () => {
    expect(addWorkingDays("2026-01-08", 2, ["2026-01-12"])).toBe("2026-01-13");
    expect(welcomeDueAt("2026-01-09T03:00:00.000Z", 2, [], ZONE)).toBe("2026-01-12T14:00:00.000Z"); // still Thursday in New York
    const { ctx, id } = sent();
    recordAccepted(id, {}, ctx);
    expect(followUps(at(ctx, "2026-01-17T15:00:00.000Z")).welcomes).toEqual([]);
    expect(followUps(at(ctx, "2026-01-19T15:00:00.000Z")).welcomes).toEqual([id]);
  });

  it("a second yes does not move the timer", () => {
    const { ctx, id } = sent();
    recordAccepted(id, {}, ctx);
    recordAccepted(id, {}, at(ctx, "2026-01-09T15:00:00.000Z"));
    expect(getRequest(id, ctx)!.welcomeDueAt).toBe("2026-01-12T14:00:00.000Z");
  });

  it("a reply before the timer cancels it, wherever it was written down", () => {
    const { ctx, id, personId } = sent();
    recordAccepted(id, {}, ctx);
    recordInteraction({ personId, kind: "inbound-message", occurredAt: "2026-01-09T12:00:00.000Z", summary: "Thanks!", source: "linkedin", externalRef: "x" }, ctx);
    const monday = at(ctx, "2026-01-12T15:00:00.000Z");
    expect(followUps(monday)).toEqual({ replied: [id], welcomes: [], failed: [] });
    expect(getRequest(id, ctx)).toMatchObject({ status: "replied", welcomeDueAt: null, welcome: null });
    expect(followUps(at(ctx, "2026-02-12T15:00:00.000Z"))).toEqual({ replied: [], welcomes: [], failed: [] });
  });

  it("a reply between the draft and the approval stops the welcome, and between approval and sending too", () => {
    const { ctx, id, personId } = sent();
    recordAccepted(id, {}, ctx);
    const monday = at(ctx, "2026-01-12T15:00:00.000Z");
    followUps(monday);
    expect(() => approveWelcome(id, { text: "Hi", conversationRead: false }, monday)).toThrow("Read the whole conversation");
    approveWelcome(id, { text: "Hi Ana, thanks.", conversationRead: true }, monday);
    expect(readyToSend(id, monday)).toMatchObject({ maySend: true, text: "Hi Ana, thanks." });
    recordInteraction({ personId, kind: "inbound-message", occurredAt: "2026-01-12T15:05:00.000Z", summary: "Hi!", source: "linkedin", externalRef: "x" }, ctx);
    expect(readyToSend(id, at(ctx, "2026-01-12T15:06:00.000Z"))).toMatchObject({ maySend: false, why: "They wrote. Answer that instead." });
  });

  it("one unanswered welcome means stop", () => {
    const { ctx, id } = sent();
    recordAccepted(id, {}, ctx);
    const monday = at(ctx, "2026-01-12T15:00:00.000Z");
    followUps(monday);
    approveWelcome(id, { text: "Hi Ana, thanks.", conversationRead: true }, monday);
    recordSent(id, { text: "Hi Ana, thanks." }, monday);
    const later = at(ctx, "2026-06-01T15:00:00.000Z");
    expect(followUps(later).welcomes).toEqual([]);
    expect(readyToSend(id, later).maySend).toBe(false);
  });

  it("later means silence until their date, for every sender", () => {
    const { ctx, id, personId } = sent();
    recordReplied(id, {}, ctx);
    expect(() => recordLater(id, { until: "2026-02-31" }, ctx)).toThrow("still to come");
    recordLater(id, { until: "2026-02-14" }, ctx); // a Saturday
    expect(getRequest(id, ctx)!.laterUntil).toBe("2026-02-16T14:00:00.000Z");
    expect(contactCheck(personId, { ...ctx, forAgent: true, agentId: "dev-tool" }).state).not.toBe("free");
    expect(followUps(at(ctx, "2026-02-13T15:00:00.000Z")).welcomes).toEqual([]);
    const back = at(ctx, "2026-02-16T14:00:00.000Z");
    expect(followUps(back).welcomes).toEqual([id]);
    expect(getRequest(id, back)!.welcome).toContain("You asked me to come back to you");
  });

  it("keeps the right day for 'later' in a zone far ahead", () => {
    const { ctx, id } = sent({ ...context(), zone: "Pacific/Kiritimati" });
    recordLater(id, { until: "2026-02-16" }, ctx);
    expect(getRequest(id, ctx)!.laterUntil).toBe("2026-02-15T19:00:00.000Z"); // 09:00 on the 16th there
  });

  it("a no ends it", () => {
    const { ctx, id } = sent();
    recordAccepted(id, {}, ctx);
    recordNo(id, ctx);
    expect(followUps(at(ctx, "2026-01-12T15:00:00.000Z")).welcomes).toEqual([]);
  });

  it("refuses times that cannot be true", () => {
    const { ctx, id } = sent();
    expect(() => recordAccepted(id, { at: "2026-01-09T15:00:00.000Z" }, ctx)).toThrow("still to come");
    expect(() => recordAccepted(id, { at: "2026-01-01T15:00:00.000Z" }, ctx)).toThrow("before the message");
  });
});

describe("weekly room", () => {
  it("counts approved, sent and other senders, and never passes the total", () => {
    const ctx = context({ weekly: { total: 3, daily: 2, applications: 1, held: 0 } });
    const { id } = sent(ctx);
    expect(weeklyRoom(ctx)).toMatchObject({ week: "2026-01-05", used: 1, left: 2, shares: { daily: { used: 1, left: 1 }, application: { left: 1 }, held: { left: 0 } } });
    setOutsideRequests("2026-01-05", "another tool", 2, ctx);
    expect(weeklyRoom(ctx)).toMatchObject({ used: 3, left: 0, shares: { daily: { left: 0 }, application: { left: 0 } } });
    expect(() => requireRoom("application", ctx)).toThrow("are used");
    person(ctx, "Ben Two", "CTO", "Beta");
    event(ctx, "Beta");
    expect(pickToday(ctx)).toMatchObject({ picked: [], note: "This week's room for the daily two is used." });
    expect(weeklyRoom(at(ctx, "2026-01-12T15:00:00.000Z"))).toMatchObject({ week: "2026-01-12", used: 0, left: 3 });
    expect(getRequest(id, ctx)!.sentAt).toBe(THURSDAY);
  });
});

describe("results", () => {
  it("counts per event type, role and wording, and says when it is too few", () => {
    const ctx = context({ minimumResults: 1 });
    const { id } = sent(ctx);
    recordAccepted(id, {}, ctx);
    recordReplied(id, {}, ctx);
    recordResult(id, "call", {}, ctx);
    const row = { sent: 1, accepted: 1, answered: 1, calls: 1, work: 0, tooFew: null };
    expect(results(ctx)).toMatchObject({ total: row, byEvent: [{ name: "A launch", ...row }], byRole: [{ name: "CTO", ...row }], byWording: [row] });
    expect(results(context({}, ctx.db)).total.tooFew).toBe("Too few to say (1 of 10).");
  });
});

describe("the inbox", () => {
  const sweep = (ctx: Ctx, sender: string, text: string, sentAt: string) => recordPlatformInboxSweep({ platformId: "linkedin", accountId: "main", now: sentAt, result: {
    authState: "ok", invites: [], threads: [{ source: "linkedin", externalThreadId: `t-${sender}`, sender, subject: "Hello", category: "direct-message", urgency: "normal", unread: true, deepLink: "https://www.linkedin.com/messaging/thread/1",
      messages: [{ externalMessageId: `m-${sender}`, sender, sentAt, direction: "inbound", excerpt: text, deepLink: "https://www.linkedin.com/messaging/thread/1" }] }],
  } as never }, { db: ctx.db });

  it("shows a message read from the inbox in the conversation, in order, and it stops the welcome", () => {
    const { ctx, personId, id, note } = sent();
    const later = at(ctx, "2026-01-09T15:00:00.000Z");
    recordAccepted(id, {}, later);
    sweep(ctx, "Ana One", "Thanks for the note!", "2026-01-10T15:00:00.000Z");
    sweep(ctx, "Somebody Else", "Not about this.", "2026-01-10T16:00:00.000Z");
    expect(conversation(personId, ctx).map(({ from, text }) => ({ from, text }))).toEqual([{ from: "you", text: note }, { from: "them", text: "Thanks for the note!" }]);
    const due = at(ctx, "2026-01-13T15:00:00.000Z");
    followUps(due);
    expect(getRequest(id, due)!.status).toBe("replied");
    expect(() => approveWelcome(id, { text: "Welcome", conversationRead: true }, due)).toThrow();
  });

  it("shows a reply read from a job board, and keeps the person on the page until it is answered", () => {
    const { ctx, personId, id } = sent();
    recordAccepted(id, {}, at(ctx, "2026-01-09T15:00:00.000Z"));
    ctx.db.prepare(`INSERT INTO board_message_threads (tracker_id, thread_id, counterpart, url, last_message_at, direction, excerpt, observed_at)
      VALUES ('board', '1', 'Ana One', 'https://board.example/1', '2026-01-10T15:00:00.000Z', 'inbound', 'Tell me more.', '2026-01-10T15:00:00.000Z')`).run();
    const due = at(ctx, "2026-01-13T15:00:00.000Z");
    followUps(due);
    expect(conversation(personId, due).at(-1)).toMatchObject({ from: "them", text: "Tell me more." });
    expect(getRequest(id, due)!.status).toBe("replied");
    expect(waitsForAnswer(getRequest(id, due)!, due)).toBe(true);
  });

  it("sees a reply that Cardea could not match to anything", async () => {
    const { ctx, personId, id } = sent();
    recordAccepted(id, {}, at(ctx, "2026-01-09T15:00:00.000Z"));
    const sample = sampleEvents().find((item) => item.type === "message.received")! as unknown as { message: object };
    const cardea = new FakeCardea({}, { db: ctx.db });
    const answer = await cardea.send({ ...sample, eventId: "evt-reply", occurredAt: "2026-01-10T15:00:00.000Z", channel: "linkedin", account: "owner", thread: undefined, about: undefined,
      person: { profileUrl: "https://www.linkedin.com/in/ana-one/" }, message: { id: "m-reply", text: "Thanks, tell me more.", listMail: false } } as never);
    expect(answer.receipt).toBe("taken");
    const due = at(ctx, "2026-01-13T15:00:00.000Z");
    expect(conversation(personId, due).at(-1)).toMatchObject({ from: "them" });
    followUps(due);
    expect(getRequest(id, due)!.status).toBe("replied");
    const other = person(ctx, "Bo Two", "CTO", "Beta");
    expect(contactCheck(other, ctx).state).toBe("free");
    await cardea.send({ ...sample, eventId: "evt-other", occurredAt: "2026-01-07T15:00:00.000Z", channel: "linkedin", account: "owner", thread: undefined, about: undefined,
      person: { name: "Bo Two", profileUrl: "https://linkedin.com/in/bo-two" }, message: { id: "m-other", text: "Hello there.", listMail: false } } as never);
    expect(contactCheck(other, ctx).state).not.toBe("free");
  });
});
