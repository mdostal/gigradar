import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listPipeline } from "../../apply/interview-rounds.js";
import { listIssues } from "../../notify/issues.js";
import { getGig, listApplicationLedger, listInterviewRounds, listStageHistory, recordApplication, recordApplicationEvent, recordScan } from "../../store/index.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { listCardeaEvents, listCardeaQuestions } from "../../store/cardea-events.js";
import { listInteractions, recordInteraction, setRelationshipContext, upsertPerson } from "../../store/people.js";
import { approveWarmOutreach, getWarmLead, recordWarmLeadOutcome, recordWarmOutreachSent, upsertWarmLead } from "../../store/warm-leads.js";
import { cardeaContextRequestSchema, cardeaEventSchema, type CardeaEventInput } from "../contract.js";
import { answerCardeaQuestion } from "../ingest.js";
import { FakeCardea, sampleEvents, type FakeConfig } from "./fake-cardea.js";

vi.mock("../../notify/desktop.js", () => ({ notifyDesktop: vi.fn(), sendDesktopNotification: vi.fn() }));

const temp = useTempDb("cardea-events");
const LEAD = "exampleboard:platform-lead";
const DATA = "exampleboard:data-engineer";
const SRE = "exampleboard:sre";
const NOW = new Date("2026-07-09T12:00:00Z");

const fake = (config: FakeConfig = {}, token?: string) => new FakeCardea(config, { db: temp.db(), token });
const stage = (key: string) => listApplicationLedger({ db: temp.db() }).find((a) => a.gigKey === key)?.stage;
const open = () => listCardeaQuestions({ open: true }, { db: temp.db() });
const everything = () => {
  listInteractions({}, { db: temp.db() }); // the people tables are made on first use
  return ["interactions", "application_stage_history", "interview_rounds", "applications", "cardea_events", "cardea_questions", "issues"]
  .map((table) => temp.db().prepare(`SELECT * FROM ${table}`).all());
};

/** From someone at Kestrel, where two applications are open. */
function kestrel(id: string, extra: Record<string, unknown> = {}, text = "Do you have time for a chat this week?"): CardeaEventInput {
  return {
    contractVersion: "1", eventId: id, type: "message.received", occurredAt: "2026-07-04T10:00:00Z", account: "owner@mail.example", channel: "email",
    sourceUrl: `https://cardea.example/e/${id}`, person: { name: "Sam Okoro", address: "sam@kestrelanalytics.example" }, thread: { id: "th-k" },
    message: { id: `<${id}@k.example>`, subject: "Your application", text, listMail: false }, ...extra,
  } as CardeaEventInput;
}

/** A LinkedIn draft GigRadar wrote, the owner approved and Cardea sent: person 1, draft (warm lead) 1, unless more exist. */
function sentDraft(name = "Rin Vale", gigKey = SRE, channel = "linkedin-message"): { personId: number; draftId: number } {
  const db = temp.db();
  const person = upsertPerson({ name }, { db });
  setRelationshipContext(person.id, { howKnown: "Worked together before", warmthTier: "warm" }, { db });
  const lead = upsertWarmLead({ personId: person.id, gigKey, relation: "connection", source: "detect" }, { db });
  const message = `Hi ${name}, would you refer me?`;
  approveWarmOutreach(lead.id, { message, approach: "referral-ask", channel, ownerApproved: true }, { db });
  recordWarmOutreachSent(lead.id, { sentAt: "2026-07-02T09:00:00Z" }, { db });
  return { personId: person.id, draftId: lead.id };
}

/** A LinkedIn outcome from Cardea. */
function outcome(id: string, type: "linkedin.accepted" | "linkedin.replied", outreach: Record<string, unknown>, extra: Record<string, unknown> = {}): CardeaEventInput {
  return {
    contractVersion: "1.1", eventId: id, type, occurredAt: "2026-07-08T14:00:00Z", account: "owner-linkedin", channel: "linkedin",
    sourceUrl: `https://cardea.example/e/${id}`, outreach, ...extra,
  } as CardeaEventInput;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const db = temp.db();
  const gig = (externalId: string, title: string, company: string, host: string) => ({ sourceId: "exampleboard", externalId, title, company, url: `https://${host}/jobs/${externalId}` });
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [
    { ...gig("platform-lead", "Platform Lead", "Northwind Robotics", "northwind.example"), rate: { min: 90, max: 110, unit: "hour" as const } },
    gig("data-engineer", "Data Engineer", "Kestrel Analytics", "kestrelanalytics.example"),
    gig("sre", "Site Reliability Engineer", "Kestrel Analytics", "kestrelanalytics.example"),
  ] }], { db });
  for (const gigKey of [LEAD, DATA, SRE]) {
    recordApplication({ gigKey, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-07-01T09:00:00.000Z" }, { db, learnedFrom: "manual" });
  }
  return () => { vi.useRealTimers(); };
});

describe("the sample events, sent by a fake Cardea", () => {
  it("update stage, rounds, history and the living list, each with a link to its source", async () => {
    const cardea = fake();
    const [invite, reply, booked, moved, cancelled, call] = sampleEvents();
    expect(await cardea.send(invite!)).toMatchObject({ receipt: "taken", match: { status: "matched", gigKey: LEAD }, threadIsTheirs: "yes", application: { stage: "interview", nextStep: { action: "reply" } } });
    expect(stage(LEAD)).toBe("interview");
    expect(listStageHistory({ gigKey: LEAD }, { db: temp.db() }).at(-1)).toMatchObject({ toStage: "interview", learnedFrom: "cardea", evidence: "https://cardea.example/e/evt-1" });

    expect(await cardea.send(reply!)).toMatchObject({ changes: expect.arrayContaining(["history", "replied"]), application: { nextStep: { action: "wait" } } });

    await cardea.send(booked!);
    const rounds = () => listInterviewRounds({ gigKey: LEAD }, { db: temp.db() });
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]).toMatchObject({ startsAt: "2026-07-10T15:00:00.000Z", evidence: "https://cardea.example/e/evt-3" });
    await cardea.send(moved!);
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]!.startsAt).toBe("2026-07-13T15:00:00.000Z");
    await cardea.send(cancelled!);
    expect(rounds()[0]!.outcome).toBe("cancelled");

    expect(await cardea.send(call!)).toMatchObject({ match: { gigKey: LEAD }, application: { agreedNext: { text: "Send two references" } } });
    expect(rounds()).toHaveLength(2);
    expect(listPipeline({ db: temp.db() }).find((e) => e.gigKey === LEAD)?.agreedNext).toMatchObject({ text: "Send two references", by: "operator", sourceUrl: "https://cardea.example/e/evt-6" });
    expect(listInteractions({ gigKeys: [LEAD] }, { db: temp.db() }).filter((i) => i.source === "cardea")).toHaveLength(6);
  });

  it("a scam judgement is reported unverified and blocks nothing", async () => {
    const answer = await fake().send(sampleEvents()[6]!);
    expect(answer).toMatchObject({ receipt: "taken", threadIsTheirs: "no" });
    expect(temp.db().prepare("SELECT * FROM scam_incidents").all()).toMatchObject([{ sender_domain: "quickhire.example", verified: 0 }]);
    expect(listIssues({ open: true }, { db: temp.db() }).map((i) => i.source)).toEqual(["cardea"]);
  });

  it("the same events again change nothing, nor does the same message under a new event id", async () => {
    sentDraft();
    const cardea = fake();
    for (const event of sampleEvents()) await cardea.send(event);
    await cardea.send(kestrel("k1"));
    const before = everything();
    for (const event of [...sampleEvents(), kestrel("k1"), { ...sampleEvents()[0]!, eventId: "evt-1-again" }, { ...sampleEvents()[8]!, eventId: "evt-9-again" }]) {
      expect(await cardea.send(event)).toMatchObject({ receipt: "already-had", changes: [] });
    }
    expect(everything()).toEqual(before);
  });

  it("a booking event that arrives late does not undo a newer one", async () => {
    const cardea = fake();
    const events = sampleEvents();
    await cardea.send({ ...events[3]!, about: { gigKey: LEAD } } as CardeaEventInput);
    expect((await cardea.send(events[2]!)).changes).toEqual([]);
    expect(listInterviewRounds({ gigKey: LEAD }, { db: temp.db() }).map((r) => r.startsAt)).toEqual(["2026-07-13T15:00:00.000Z"]);
  });
});

describe("an uncertain match", () => {
  it("is asked once for the whole conversation, changes nothing until answered, then applies all of it", async () => {
    const cardea = fake();
    const first = await cardea.send(kestrel("k1"));
    expect(first).toMatchObject({ match: { status: "could-be" }, threadIsTheirs: "not-sure", changes: [] });
    expect(first.match.candidates!.map((c) => c.ref).sort()).toEqual([`gig:${DATA}`, `gig:${SRE}`]);
    expect(first.match.candidates!.every((c) => c.reason)).toBe(true);
    const second = await cardea.send(kestrel("k2", { occurredAt: "2026-07-05T10:00:00Z" }, "Please book an interview with us."));
    expect(second.questionId).toBe(first.questionId);
    expect(open()).toHaveLength(1);
    expect(listInteractions({ gigKeys: [DATA, SRE] }, { db: temp.db() })).toEqual([]);
    expect(listIssues({ open: true }, { db: temp.db() })).toHaveLength(1);

    answerCardeaQuestion(first.questionId!, `gig:${SRE}`, { db: temp.db() });
    expect(listInteractions({ gigKeys: [SRE] }, { db: temp.db() })).toHaveLength(2);
    expect(listInteractions({ gigKeys: [DATA] }, { db: temp.db() })).toEqual([]);
    expect(listIssues({ open: true }, { db: temp.db() })).toEqual([]);
    expect(answerCardeaQuestion(first.questionId!, `gig:${SRE}`, { db: temp.db() }).alreadyAnswered).toBe(true);
    expect(() => answerCardeaQuestion(first.questionId!, `gig:${DATA}`, { db: temp.db() })).toThrow(/already answered/);

    expect(await cardea.send(kestrel("k3", { occurredAt: "2026-07-06T10:00:00Z" }))).toMatchObject({ match: { status: "matched", gigKey: SRE } });
    expect(open()).toEqual([]);
  });

  it("\"none\" closes the conversation for good", async () => {
    const cardea = fake();
    const { questionId } = await cardea.send(kestrel("k1"));
    answerCardeaQuestion(questionId!, "none", { db: temp.db() });
    expect(await cardea.send(kestrel("k2"))).toMatchObject({ match: { status: "none" }, threadIsTheirs: "no" });
    expect(open()).toEqual([]);
  });

  it("is settled by a later event that names the job", async () => {
    const cardea = fake();
    await cardea.send(kestrel("k1"));
    expect(await cardea.send(kestrel("k2", { about: { gigKey: DATA } }))).toMatchObject({ match: { status: "matched", gigKey: DATA } });
    expect(open()).toEqual([]);
    expect(listIssues({ open: true }, { db: temp.db() })).toEqual([]);
    expect(listInteractions({ gigKeys: [DATA] }, { db: temp.db() })).toHaveLength(2);
  });

  it("a stranger claiming to work at the company is asked about, never believed", async () => {
    const claim = kestrel("k1", { person: { name: "Pat", address: "pat@freemail.example", employer: "Northwind Robotics" } }, "We must reject your application.");
    expect(await fake().send(claim)).toMatchObject({ match: { status: "could-be" } });
    expect(stage(LEAD)).toBe("applied");
  });

  it("a rejection waiting on an answer moves only the job it was about", async () => {
    const cardea = fake();
    const { questionId } = await cardea.send(kestrel("k1", {}, "Unfortunately we will not be moving forward with your application."));
    expect([stage(DATA), stage(SRE)]).toEqual(["applied", "applied"]);
    answerCardeaQuestion(questionId!, `gig:${DATA}`, { db: temp.db() });
    expect([stage(DATA), stage(SRE)]).toEqual(["rejected", "applied"]);
  });
});

describe("what is refused or left alone", () => {
  it("sign-in codes, bad shapes and far future times are refused and leave no trace", async () => {
    const cardea = fake();
    const before = everything();
    const code = await cardea.send(kestrel("k1", {}, "Your verification code is 482913."));
    expect(code).toMatchObject({ receipt: "refused" });
    expect(JSON.stringify(code)).not.toContain("482913");
    expect(await cardea.send(kestrel("k2", { person: {} }))).toMatchObject({ receipt: "refused", reason: expect.stringContaining("person") });
    expect(await cardea.send(kestrel("k3", { occurredAt: "2026-08-04T10:00:00Z" }))).toMatchObject({ receipt: "refused" });
    expect(everything()).toEqual(before);
  });

  it("keeps no message text", async () => {
    await fake().send(kestrel("k1", {}, "A very particular sentence."));
    expect(JSON.stringify(everything())).not.toContain("very particular");
  });

  it("a stranger's message about nothing here is not the job search's", async () => {
    expect(await fake().send(kestrel("k1", { person: { name: "Lee", address: "lee@garden.example" } }, "Your mower is ready."))).toMatchObject({ match: { status: "none" }, threadIsTheirs: "no", changes: [] });
  });

  it("a job without an application gets history but no application", async () => {
    recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId: "new", title: "New Role", company: "Harbor", url: "https://harbor.example/jobs/new" }] }], { db: temp.db() });
    expect((await fake().send(kestrel("k1", { about: { gigKey: "exampleboard:new" } }))).changes).toEqual(["history"]);
    expect(getGig("exampleboard:new", { db: temp.db() })).toBeDefined();
    expect(stage("exampleboard:new")).toBeUndefined();
  });
});

describe("late, mixed up and look-alike events", () => {
  const ics = (start: string) => ["BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:uid-9", "SUMMARY:Interview", `DTSTART:${start}`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const invited = (id: string, at: string, start: string) => kestrel(id, { occurredAt: at, about: { gigKey: LEAD }, message: { id: `<${id}>`, subject: "Invite", text: "See the invite.", listMail: false, calendar: ics(start) } });
  const booking = (id: string, type: string, at: string, start: string, more: Record<string, unknown> = {}) => ({
    contractVersion: "1", eventId: id, type, occurredAt: at, account: "owner@mail.example", channel: "email", about: { gigKey: LEAD },
    booking: { id: "bk-9", calendarUid: "uid-9", title: "Interview", startsAt: start, timeZone: "UTC", people: [], ...more },
  } as CardeaEventInput);
  const call = (id: string, startedAt: string, more: Record<string, unknown> = {}) => ({
    contractVersion: "1", eventId: id, type: "call.completed", occurredAt: "2026-07-08T18:00:00Z", account: "owner@mail.example", channel: "phone", about: { gigKey: LEAD },
    call: { id, startedAt, summary: `Summary ${id}.`, purpose: "interview", ...more },
  } as CardeaEventInput);
  const rounds = () => listInterviewRounds({ gigKey: LEAD }, { db: temp.db() });

  it("an older invite in a message does not undo a moved or cancelled booking", async () => {
    const cardea = fake();
    await cardea.send(booking("b1", "booking.moved", "2026-07-05T10:00:00Z", "2026-07-13T15:00:00Z"));
    await cardea.send(invited("m1", "2026-07-04T10:00:00Z", "20260710T150000Z"));
    expect(rounds()).toMatchObject([{ startsAt: "2026-07-13T15:00:00.000Z" }]);
    await cardea.send(booking("b2", "booking.cancelled", "2026-07-06T10:00:00Z", "2026-07-13T15:00:00Z"));
    await cardea.send(invited("m2", "2026-07-05T12:00:00Z", "20260710T150000Z"));
    expect(rounds()).toMatchObject([{ startsAt: "2026-07-13T15:00:00.000Z", outcome: "cancelled" }]);
  });

  it("an older booking does not undo a newer invite, and a newer invite still moves it", async () => {
    const cardea = fake();
    await cardea.send(invited("m1", "2026-07-05T10:00:00Z", "20260713T150000Z"));
    await cardea.send(booking("b1", "booking.made", "2026-07-04T10:00:00Z", "2026-07-10T15:00:00Z"));
    expect(rounds()).toMatchObject([{ startsAt: "2026-07-13T15:00:00.000Z" }]);
    await cardea.send(invited("m2", "2026-07-06T10:00:00Z", "20260714T150000Z"));
    expect(rounds()).toMatchObject([{ startsAt: "2026-07-14T15:00:00.000Z" }]);
  });

  it("a call is not taken for an interview it was not, and starts when it started", async () => {
    const cardea = fake();
    await cardea.send(booking("b1", "booking.made", "2026-07-04T10:00:00Z", "2026-07-08T15:00:00Z"));
    await cardea.send(call("other", "2026-07-08T15:05:00Z", { purpose: "other" }));
    await cardea.send(call("elsewhere", "2026-07-08T15:05:00Z", { bookingId: "bk-other" }));
    await cardea.send(call("later", "2026-07-08T17:00:00Z"));
    expect(rounds().find((r) => r.externalUid === "uid-9")).toMatchObject({ debriefedAt: null, notes: null });
    expect(rounds().map((r) => r.startsAt).sort()).toEqual(["2026-07-08T15:00:00.000Z", "2026-07-08T15:05:00.000Z", "2026-07-08T17:00:00.000Z"]);
    await cardea.send(call("real", "2026-07-08T15:02:00Z", { bookingId: "bk-9" }));
    expect(rounds().find((r) => r.externalUid === "uid-9")).toMatchObject({ notes: "Summary real." });
  });

  it("a call that names no booking is written up on the interview that began with it", async () => {
    const cardea = fake();
    await cardea.send(booking("b1", "booking.made", "2026-07-04T10:00:00Z", "2026-07-08T15:00:00Z"));
    await cardea.send(call("real", "2026-07-08T15:04:00Z"));
    expect(rounds()).toMatchObject([{ externalUid: "uid-9", notes: "Summary real." }]);
  });

  it("a booking is not lost to a newer event that matched nothing", async () => {
    const cardea = fake();
    const unknown = { ...booking("b2", "booking.moved", "2026-07-06T10:00:00Z", "2026-07-13T15:00:00Z"), about: undefined } as CardeaEventInput;
    expect((await cardea.send(unknown)).match.status).toBe("none");
    await cardea.send(booking("b1", "booking.made", "2026-07-05T10:00:00Z", "2026-07-10T15:00:00Z"));
    expect(rounds()).toMatchObject([{ startsAt: "2026-07-10T15:00:00.000Z" }]);
  });

  it("an event that ties two open questions together answers both", async () => {
    const cardea = fake();
    await cardea.send(kestrel("k1"));
    const sam = { person: { name: "Sam Okoro", address: "sam@kestrelanalytics.example" }, about: undefined };
    await cardea.send({ ...booking("b1", "booking.made", "2026-07-05T10:00:00Z", "2026-07-10T15:00:00Z"), ...sam } as CardeaEventInput);
    expect(open()).toHaveLength(2);
    await cardea.send({ ...booking("b2", "booking.moved", "2026-07-06T10:00:00Z", "2026-07-13T15:00:00Z"), ...sam, thread: { id: "th-k" }, about: { gigKey: SRE } } as CardeaEventInput);
    expect(open()).toEqual([]);
    expect(listIssues({ open: true }, { db: temp.db() })).toEqual([]);
    expect(listInterviewRounds({ gigKey: SRE }, { db: temp.db() })).toMatchObject([{ startsAt: "2026-07-13T15:00:00.000Z" }]);
  });

  it("a stranger with the listing's link cannot close the application", async () => {
    const no = "Unfortunately we will not be moving forward with your application. https://northwind.example/jobs/platform-lead";
    expect(await fake().send(kestrel("k1", { person: { name: "Pat", address: "pat@freemail.example" } }, no))).toMatchObject({ match: { status: "could-be" } });
    expect(stage(LEAD)).toBe("applied");
    await fake().send(kestrel("k2", { person: { name: "Dana", address: "dana@northwind.example" }, thread: { id: "th-2" } }, no));
    expect(stage(LEAD)).toBe("rejected");
  });

  it("nor by linking to it first and rejecting later, nor with an invite file", async () => {
    const pat = { person: { name: "Pat", address: "pat@freemail.example" } };
    const link = "https://northwind.example/jobs/platform-lead";
    const cardea = fake();
    expect((await cardea.send(kestrel("k1", pat, `Is this still open? ${link}`))).match).toEqual({ status: "matched", gigKey: LEAD });
    expect(await cardea.send(kestrel("k2", { ...pat, occurredAt: "2026-07-05T10:00:00Z" }, "Unfortunately we will not be moving forward with your application."))).toMatchObject({ match: { status: "could-be" } });
    expect(stage(LEAD)).toBe("applied");
    expect(await cardea.send(kestrel("k4", { ...pat, thread: { id: "th-4" } }, "Unfortunately we will not be moving forward with your application."))).toMatchObject({ match: { status: "could-be" } });
    expect(stage(LEAD)).toBe("applied");
    const file = { id: "<k3>", subject: "Time", text: `See ${link}`, listMail: false, calendar: ics("20260710T150000Z") };
    expect(await cardea.send(kestrel("k3", { ...pat, thread: { id: "th-3" }, message: file }))).toMatchObject({ match: { status: "could-be" } });
    expect(rounds()).toEqual([]);
  });

  it("and small talk after the link does not make the sender trusted", async () => {
    const pat = { person: { name: "Pat", address: "pat@freemail.example" } };
    const no = "Unfortunately we will not be moving forward with your application.";
    const cardea = fake();
    const say = (id: string, thread: string, text: string) => cardea.send(kestrel(id, { ...pat, thread: { id: thread } }, text));
    await say("p1", "t1", "Is this still open? https://northwind.example/jobs/platform-lead");
    await say("p2", "t2", "Hello again");
    await say("p3", "t2", no);
    await say("p4", "t3", no);
    await say("p5", "t1", no);
    expect((await say("p6", "t1", "Any thoughts?")).match.status).toBe("could-be");
    await cardea.send(kestrel("p7", { ...pat, type: "message.sent", thread: { id: "t1" } }, "Who are you?"));
    expect(stage(LEAD)).toBe("applied");
    expect(open()).toHaveLength(3);
    // "None of these" holds for the rest of the conversation.
    for (const q of open()) answerCardeaQuestion(q.id, "none", { db: temp.db() });
    expect((await say("p8", "t1", "Hi?")).match.status).toBe("none");
    expect((await say("p9", "t1", no)).match.status).toBe("none");
    expect(open()).toEqual([]);
    expect(stage(LEAD)).toBe("applied");
  });

  it("a late invite in the thread of a booking without a calendar id adds no second round", async () => {
    const cardea = fake();
    await cardea.send({ ...booking("b1", "booking.moved", "2026-07-05T10:00:00Z", "2026-07-13T15:00:00Z", { calendarUid: undefined }), thread: { id: "th-k" } } as CardeaEventInput);
    await cardea.send(invited("m1", "2026-07-04T10:00:00Z", "20260710T150000Z"));
    expect(rounds()).toMatchObject([{ startsAt: "2026-07-13T15:00:00.000Z" }]);
  });

  it("a call on a cancelled booking shows it took place", async () => {
    const cardea = fake();
    await cardea.send(booking("b1", "booking.cancelled", "2026-07-04T10:00:00Z", "2026-07-08T15:00:00Z"));
    await cardea.send(booking("b2", "booking.made", "2026-07-05T10:00:00Z", "2026-07-08T15:00:00Z"));
    await cardea.send(booking("b3", "booking.cancelled", "2026-07-06T10:00:00Z", "2026-07-08T15:00:00Z"));
    await cardea.send(call("real", "2026-07-08T15:00:00Z", { bookingId: "bk-9" }));
    expect(rounds()).toMatchObject([{ outcome: null, notes: "Summary real." }]);
  });

  it("a company's automatic mail about nothing here is not taken for the one application there, even after a confirmation", async () => {
    const harbor = "exampleboard:harbor";
    recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId: "harbor", title: "Tech Lead", company: "Harborlight", url: "https://boards.example/harbor" }] }], { db: temp.db() });
    recordApplication({ gigKey: harbor, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-07-01T09:00:00.000Z" }, { db: temp.db(), learnedFrom: "manual" });
    const from = (id: string, address: string, subject: string, text: string) =>
      fake().send(kestrel(id, { person: { address }, thread: { id }, message: { id: `<${id}>`, subject, text, listMail: false } }));
    expect((await from("h1", "no-reply@harborlight.example", "Application received", "Thank you for applying. We have received your application.")).match.gigKey).toBe(harbor);
    const notice = await from("h2", "no-reply@harborlight.example", "New sign-in to your account", "A new device signed in.");
    expect(notice.match.gigKey).toBeUndefined();
    expect(notice.changes).not.toContain("waiting for your reply");
    expect(notice.threadIsTheirs).toBe("not-sure");
    expect((await from("h3", "kim@harborlight.example", "Hello", "Do you have time for a chat?")).match.gigKey).toBe(harbor);
  });
});

describe("what came of a LinkedIn outreach", () => {
  const lead = (id: number) => getWarmLead(id, { db: temp.db() });
  const cardeaHistory = (personId: number) => listInteractions({ personIds: [personId] }, { db: temp.db() }).filter((i) => i.source === "cardea");

  it("the sample events: an accepted request goes into the history, an answer marks the draft replied", async () => {
    const { personId, draftId } = sentDraft();
    const cardea = fake();
    const [accepted, replied] = sampleEvents().slice(7);
    expect(await cardea.send(accepted!)).toMatchObject({ receipt: "taken", changes: ["history", "connection accepted"] });
    expect(lead(draftId)).toMatchObject({ status: "sent" });
    expect(cardeaHistory(personId)).toMatchObject([{ kind: "fact", summary: "Accepted the LinkedIn connection request." }]);

    expect(await cardea.send(replied!)).toMatchObject({ receipt: "taken", changes: ["history", "replied"] });
    expect(lead(draftId)).toMatchObject({ status: "replied" });
    expect(listCardeaEvents({}, { db: temp.db() }).map((e) => e.sourceUrl)).toEqual(["https://cardea.example/e/evt-8", "https://cardea.example/e/evt-9"]);
  });

  it("is sent once: the same event, or the same outcome for the same draft under a new id, changes nothing", async () => {
    const { draftId } = sentDraft();
    const cardea = fake();
    await cardea.send(outcome("o1", "linkedin.accepted", { draftId }));
    await cardea.send(outcome("o2", "linkedin.replied", { draftId }));
    const before = [everything(), lead(draftId)];
    for (const event of [outcome("o1", "linkedin.accepted", { draftId }), outcome("o3", "linkedin.accepted", { draftId }), outcome("o4", "linkedin.replied", { draftId }, { occurredAt: "2026-07-09T08:00:00Z" })]) {
      expect(await cardea.send(event)).toMatchObject({ receipt: "already-had", changes: [] });
    }
    expect([everything(), lead(draftId)]).toEqual(before);
  });

  it("an id GigRadar does not know is refused, never guessed, and leaves no trace", async () => {
    const { personId, draftId } = sentDraft();
    const other = sentDraft("Kit Lowe", DATA);
    const cardea = fake();
    const before = [everything(), lead(draftId), lead(other.draftId)];
    const cases: [CardeaEventInput, string][] = [
      [outcome("u1", "linkedin.replied", { draftId: 999 }), "outreach.draftId"],
      [outcome("u2", "linkedin.accepted", { personId: 999 }), "outreach.personId"],
      [outcome("u3", "linkedin.replied", { draftId, personId: other.personId }), "different people"],
      [outcome("u4", "linkedin.replied", {}), "outreach"],
    ];
    for (const [event, reason] of cases) {
      const answer = await cardea.send(event);
      expect(answer).toMatchObject({ receipt: "refused", reason: expect.stringContaining(reason) });
    }
    expect((await cardea.post("events", JSON.stringify(outcome("u5", "linkedin.replied", { personId: 4242 })))).status).toBe(422);
    expect([everything(), lead(draftId), lead(other.draftId)]).toEqual(before);
    expect(personId).not.toBe(other.personId);
  });

  it("carries no text of the answer, nor anything else: such an event is refused", async () => {
    const { draftId } = sentDraft();
    const cardea = fake();
    const before = everything();
    for (const extra of [
      { outreach: { draftId, text: "Happy to help, call me." } },
      { message: { id: "m1", text: "Happy to help, call me.", listMail: false } },
      { thread: { id: "t1", messages: [{ at: "2026-07-08T14:00:00Z", fromOperator: false, text: "Happy to help, call me." }] } },
      { person: { name: "Rin Vale" } },
      { channel: "email" },
    ]) {
      const answer = await cardea.send(outcome("x1", "linkedin.replied", { draftId }, extra));
      expect(answer.receipt).toBe("refused");
      expect(JSON.stringify(answer)).not.toContain("call me");
    }
    expect(everything()).toEqual(before);
    expect(lead(draftId)).toMatchObject({ status: "sent" });
  });

  it("with only a person, moves their one sent LinkedIn draft, and none when several are out", async () => {
    const { personId, draftId } = sentDraft();
    expect(await fake().send(outcome("p1", "linkedin.replied", { personId }))).toMatchObject({ receipt: "taken", changes: ["history", "replied"] });
    expect(lead(draftId)).toMatchObject({ status: "replied" });

    const two = sentDraft("Kit Lowe", DATA);
    const db = temp.db();
    const second = upsertWarmLead({ personId: two.personId, gigKey: LEAD, relation: "connection", source: "detect" }, { db });
    approveWarmOutreach(second.id, { message: "Hi again, would you refer me?", approach: "referral-ask", channel: "linkedin-message", ownerApproved: true }, { db });
    recordWarmOutreachSent(second.id, { sentAt: "2026-07-03T09:00:00Z" }, { db });
    const answer = await fake().send(outcome("p2", "linkedin.replied", { personId: two.personId }));
    expect(answer).toMatchObject({ receipt: "taken", changes: ["history", "several drafts are out to this person: send draftId to move one"] });
    expect([lead(two.draftId)?.status, lead(second.id)?.status]).toEqual(["sent", "sent"]);
    expect(cardeaHistory(two.personId)).toMatchObject([{ kind: "inbound-message" }]);
  });

  it("an answer to a draft the owner already closed keeps what the owner said", async () => {
    const { draftId } = sentDraft();
    recordWarmLeadOutcome(draftId, "declined", { at: "2026-07-05T09:00:00Z" }, { db: temp.db() });
    expect(await fake().send(outcome("c1", "linkedin.replied", { draftId }))).toMatchObject({ receipt: "taken", changes: ["history", "draft already declined: kept"] });
    expect(lead(draftId)).toMatchObject({ status: "declined" });
  });
});

describe("what Cardea is told before it answers", () => {
  it("gives stage, history, next step and pay rules by reference, and none of the owner's private side", async () => {
    const cardea = fake({ mustNotSay: ["The move planned for spring."], needs: { minimumRate: 777, engagementProfiles: [{ id: "contract", label: "Contract" }, { id: "full-777", label: "At least 777" }] } });
    for (const kind of ["inbound-message", "outbound-message", "interview", "application-viewed"] as const) {
      recordInteraction({ gigKey: LEAD, kind, summary: `PRIVATE NOTE on ${kind}`, occurredAt: "2026-07-02T11:00:00Z", source: "manual" }, { db: temp.db() });
    }
    recordApplicationEvent(LEAD, "label: PRIVATE NOTE", { source: "manual", at: "2026-07-02T12:00:00Z" }, { db: temp.db(), preserveEventText: true });
    recordInteraction({ gigKey: LEAD, kind: "note", summary: "PRIVATE NOTE", occurredAt: "2026-07-02T10:00:00Z", source: "manual" }, { db: temp.db() });
    await cardea.send(sampleEvents()[0]!);
    const before = everything();
    const answer = await cardea.ask({ channel: "email", account: "owner@mail.example", threadId: "th-1" });
    expect(answer).toMatchObject({ threadIsTheirs: "yes", application: { gigKey: LEAD, stage: "interview", payRules: [{ id: "contract", label: "Contract" }, { id: "pay-rule-2" }], postedPay: "90 to 110 per hour" } });
    expect(answer.application!.history.at(-1)).toMatchObject({ what: expect.any(String) });
    expect(answer.application!.history.map((h) => h.what)).toEqual(expect.arrayContaining(["Message from them", "Interview"]));
    expect(answer.mustNotSay).toContain("The move planned for spring.");
    const text = JSON.stringify(answer);
    for (const secret of ["777", "PRIVATE NOTE", "Kestrel"]) expect(text).not.toContain(secret);
    expect(everything()).toEqual(before);
  });

  it("asks the owner nothing when it cannot tell", async () => {
    expect(await fake().ask({ channel: "email", account: "owner@mail.example", person: { address: "sam@kestrelanalytics.example" } })).toMatchObject({ match: { status: "could-be" }, threadIsTheirs: "not-sure" });
    expect(open()).toEqual([]);
    expect(await fake().ask({ gigKey: "exampleboard:nope" })).toMatchObject({ match: { status: "none" } });
  });
});

describe("the door", () => {
  it("needs the token, a set up config, JSON and a sane size", async () => {
    const good = fake();
    const bad = await fake({}, "wrong").post("events", "{}");
    expect(bad.status).toBe(401);
    expect(await bad.text()).not.toContain(good.token);
    expect((await good.post("events", "{nope")).status).toBe(400);
    expect((await good.post("events", "{}")).status).toBe(422);
    expect((await good.post("context", "{}")).status).toBe(422);
    expect((await good.post("events", " ".repeat(6_000_000))).status).toBe(413);
    const unset = fake();
    unset.deps.readRaw = () => ({});
    expect((await unset.post("events", "{}")).status).toBe(503);
    expect(listCardeaEvents({}, { db: temp.db() })).toEqual([]);
  });
});

it("nothing on this path can send: no network call and no outreach or submit code", () => {
  const dir = new URL("../", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    expect(readFileSync(new URL(file, dir), "utf8"), file).not.toMatch(/\bfetch\(|node:https?|child_process|\/outreach\/|submit-runner|releaseOutreach|sendMessage|nodemailer|smtp/i);
  }
});

describe("the contract file", () => {
  it("has a valid sample of every event type", () => {
    const types = cardeaEventSchema.options.map((o) => o.shape.type.value).sort();
    expect(sampleEvents().map((e) => cardeaEventSchema.parse(e).type).sort()).toEqual(types);
  });

  it("shows a context request the schema takes", () => {
    const doc = readFileSync(new URL("../../../../docs/cardea-events.md", import.meta.url), "utf8");
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
    expect(cardeaContextRequestSchema.safeParse(blocks.find((b) => b.threadId)).success).toBe(true);
  });
});
