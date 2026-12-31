import { describe, expect, it } from "vitest";
import { parseCalendarInvite } from "../../inbox/interview-invite.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { getGig, listInterviewRounds, listStageHistory, recordApplication, recordScan, setApplicationStage } from "../../store/index.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { recallAnswers, rememberAnswer } from "../answer-memory.js";
import { listNotificationEvents } from "../../notify/events.js";
import { addRound, ingestInvite, listPipeline, updateRound } from "../interview-rounds.js";
import { interviewAnswerTopic, recordDebrief } from "../round-debrief.js";

const temp = useTempDb("interview-rounds-domain");
const KEY = "exampleboard:platform-lead";
const OTHER = "exampleboard:data-engineer";

function seed(): void {
  const db = temp.db();
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [
    { sourceId: "exampleboard", externalId: "platform-lead", title: "Platform Lead", company: "Northwind Robotics", url: "https://northwind.example/jobs/platform-lead" },
    { sourceId: "exampleboard", externalId: "data-engineer", title: "Data Engineer", company: "Kestrel Analytics", url: "https://kestrel.example/jobs/data-engineer" },
    { sourceId: "exampleboard", externalId: "sre", title: "Site Reliability Engineer", company: "Harbor Freightworks", url: "https://harbor.example/jobs/sre" },
  ] }], { db });
  for (const key of [KEY, OTHER, "exampleboard:sre"]) {
    recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0) }, { db, learnedFrom: "manual" });
  }
}

function stage(key: string): string | undefined {
  return (temp.db().prepare("SELECT stage FROM applications WHERE gig_key = ?").get(key) as { stage: string } | undefined)?.stage;
}

function ics(event: string[], calendar: string[] = []): string {
  return ["BEGIN:VCALENDAR", ...calendar, "BEGIN:VEVENT", ...event, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
}

describe("rounds and the application's stage", () => {
  it("a recruiter round that happened moves an applied application to screen; a technical round on to interview", () => {
    seed();
    const db = temp.db();
    const now = "2026-12-09T12:00:00.000Z";
    const first = addRound(KEY, { type: "recruiter", startsAt: "2026-12-08T10:00", timeZone: "America/Chicago" }, {}, { db, now });
    expect(first.round).toMatchObject({ startsAt: "2026-12-08T16:00:00.000Z", timeZone: "America/Chicago", source: "manual" });
    expect(first.stage).toMatchObject({ from: "applied", to: "screen", changed: true });
    expect(getGig(KEY, { db })?.status).toBe("interview");
    const pending = addRound(KEY, { type: "technical" }, {}, { db, now });
    expect(pending.stage).toBeNull();
    const second = updateRound(pending.round.id, { outcome: "advanced" }, {}, { db, now });
    expect(second.stage).toMatchObject({ from: "screen", to: "interview" });
    const history = listStageHistory({ gigKey: KEY }, { db });
    expect(history.map((h) => h.toStage)).toEqual(["applied", "screen", "interview"]);
    expect(history[2]).toMatchObject({ learnedFrom: "manual", evidence: `interview-round:${second.round.id}` });
  });

  it("a round still to come moves nothing; it moves the stage once it is taken", () => {
    seed();
    const db = temp.db();
    const upcoming = addRound(KEY, { type: "recruiter", startsAt: "2026-12-12T10:00:00Z", timeZone: "UTC" }, {}, { db, now: "2026-12-10T00:00:00.000Z" });
    expect(upcoming.stage).toBeNull();
    const unscheduled = addRound(OTHER, { type: "recruiter" }, {}, { db });
    expect(unscheduled.stage).toBeNull();
    expect(updateRound(unscheduled.round.id, { outcome: "no-show" }, {}, { db }).stage).toBeNull();
    expect([stage(KEY), stage(OTHER)]).toEqual(["applied", "applied"]);
    // Saved again after its time, or written up: now it happened.
    expect(updateRound(upcoming.round.id, { notes: "went well" }, {}, { db, now: "2026-12-12T11:00:00.000Z" }).stage).toMatchObject({ to: "screen" });
    recordDebrief(unscheduled.round.id, { outcome: null, notes: "short call" }, { db });
    expect(stage(OTHER)).toBe("screen");
  });

  it("never moves an application backward, out of offer, or out of a closed stage", () => {
    seed();
    const db = temp.db();
    setApplicationStage(KEY, "interview", { source: "manual" }, { db });
    expect(addRound(KEY, { type: "recruiter" }, {}, { db }).stage).toBeNull();
    setApplicationStage(KEY, "offer", { source: "manual" }, { db });
    expect(addRound(KEY, { type: "panel" }, {}, { db }).stage).toBeNull();
    setApplicationStage(OTHER, "withdrawn", { source: "manual" }, { db });
    expect(addRound(OTHER, { type: "panel" }, {}, { db }).stage).toBeNull();
    expect(stage(KEY)).toBe("offer");
    expect(stage(OTHER)).toBe("withdrawn");
  });

  it("a round the company ended closes the application; a cancelled round says nothing", () => {
    seed();
    const db = temp.db();
    const cancelled = addRound(OTHER, { type: "panel", outcome: "cancelled" }, {}, { db });
    expect(cancelled.stage).toBeNull();
    expect(stage(OTHER)).toBe("applied");
    const round = addRound(KEY, { type: "technical" }, {}, { db }).round;
    expect(updateRound(round.id, { outcome: "rejected" }, {}, { db }).stage).toMatchObject({ from: "applied", to: "rejected" });
    expect(getGig(KEY, { db })).toMatchObject({ status: "archived", outcomeReason: "rejected" });
  });

  it("takes wall-clock time in the round's zone, a time with an offset as it is, and refuses a time with no zone", () => {
    seed();
    const db = temp.db();
    expect(() => addRound(KEY, { type: "recruiter", startsAt: "2026-12-08T10:00" }, {}, { db })).toThrow(/needs its time zone/);
    expect(() => addRound(KEY, { type: "recruiter", startsAt: "2026-12-08T10:00", timeZone: "Central Time" }, {}, { db })).toThrow(/Unknown time zone/);
    const round = addRound(KEY, { type: "recruiter", startsAt: "2026-12-08T10:00:00-06:00", endsAt: "2026-12-08T10:45", timeZone: "America/Chicago" }, {}, { db }).round;
    expect(round).toMatchObject({ startsAt: "2026-12-08T16:00:00.000Z", endsAt: "2026-12-08T16:45:00.000Z" });
    // A new time with no zone given is read in the zone the round already has.
    expect(updateRound(round.id, { startsAt: "2026-12-09T11:00", endsAt: null }, {}, { db }).round).toMatchObject({ startsAt: "2026-12-09T17:00:00.000Z", endsAt: null, timeZone: "America/Chicago" });
  });
});

describe("invites", () => {
  const invite = (lines: string[], calendar: string[] = []) => parseCalendarInvite(ics(lines, calendar), { exclude: ["applicant@mail.example"] })!;
  const base = ["UID:evt-1@calendar.example", "SUMMARY:Technical interview: Platform Lead", "ORGANIZER;CN=Priya Raman:mailto:priya@northwind.example"];

  it("tells the person about a new, moved, cancelled and restored interview, once each, and not about what they entered (PANT-4782)", () => {
    seed();
    const db = temp.db();
    const told = () => listNotificationEvents({ db }).map((e) => `${e.kind} ${e.title.split(":")[0]} ${e.page}`).reverse();
    const page = `/gigs/${encodeURIComponent(KEY)}/interview`;
    const send = (lines: string[], evidence: string) => ingestInvite(KEY, invite([...base, ...lines]), { source: "calendar", evidence }, { db, now: at(60) });
    send(["DTSTART:20261210T150000Z"], "mail:m1");
    send(["DTSTART:20261210T150000Z"], "mail:m1");
    expect(told()).toEqual([`interview Interview ${page}`]);
    send(["DTSTART:20261211T150000Z"], "mail:m2");
    send(["DTSTART:20261211T150000Z", "STATUS:CANCELLED"], "mail:m3");
    send(["DTSTART:20261211T150000Z"], "mail:m4");
    expect(told()).toEqual(["Interview", "Interview moved", "Interview cancelled", "Interview is on again"].map((t) => `interview ${t} ${page}`));
    addRound(OTHER, { type: "technical", startsAt: "2026-12-14T15:00:00.000Z", timeZone: "UTC" }, {}, { db, now: at(60) });
    expect(told()).toHaveLength(4);
  });

  it("creates the round, then the same invite updates it: moved time, more people, cancelled, back on", () => {
    seed();
    const db = temp.db();
    const created = ingestInvite(KEY, invite([...base, "DTSTART;TZID=America/Chicago:20261210T093000", "DTEND;TZID=America/Chicago:20261210T103000"]),
      { source: "calendar", evidence: "mail:m1", at: at(60) }, { db });
    expect(created).toMatchObject({ created: true, stage: { to: "interview" }, round: {
      type: "technical", startsAt: "2026-12-10T15:30:00.000Z", timeZone: "America/Chicago", source: "calendar", evidence: "mail:m1", externalUid: "evt-1@calendar.example",
    } });
    expect(listStageHistory({ gigKey: KEY }, { db }).at(-1)).toMatchObject({ learnedFrom: "manual", evidence: "mail:m1", at: at(60) });

    const moved = ingestInvite(KEY, invite([...base.slice(0, 1), "SUMMARY:Platform Lead conversation", "DTSTART;TZID=Europe/Berlin:20261211T160000",
      "ATTENDEE;CN=Dana Whitfield:mailto:dana@northwind.example", "LOCATION:https://meet.google.com/abc-defg-hij"]), { source: "calendar", evidence: "mail:m2" }, { db });
    expect(moved).toMatchObject({ created: false, round: {
      id: created!.round.id, type: "technical", startsAt: "2026-12-11T15:00:00.000Z", endsAt: null, timeZone: "Europe/Berlin", link: "https://meet.google.com/abc-defg-hij",
      people: [{ name: "Priya Raman", email: "priya@northwind.example" }, { name: "Dana Whitfield", email: "dana@northwind.example" }], evidence: "mail:m2",
    } });

    const cancelled = ingestInvite(KEY, invite([base[0]!, "STATUS:CANCELLED"]), { source: "calendar" }, { db });
    expect(cancelled?.round).toMatchObject({ outcome: "cancelled", startsAt: "2026-12-11T15:00:00.000Z" });
    const backOn = ingestInvite(KEY, invite([base[0]!, "DTSTART:20261212T150000Z"]), { source: "calendar" }, { db });
    expect(backOn?.round).toMatchObject({ outcome: null, startsAt: "2026-12-12T15:00:00.000Z", timeZone: "UTC" });
    expect(listInterviewRounds({ gigKey: KEY }, { db })).toHaveLength(1);
  });

  it("records nothing for a cancellation of a round that was never on file", () => {
    seed();
    expect(ingestInvite(KEY, invite([base[0]!], ["METHOD:CANCEL"]), { source: "calendar" }, { db: temp.db() })).toBeUndefined();
    expect(listInterviewRounds({ gigKey: KEY }, { db: temp.db() })).toEqual([]);
  });
});

describe("mail sweep", () => {
  const mailbox = "applicant@mail.example";
  const interviewMail = {
    id: "m1", threadId: "t1", receivedAt: Date.UTC(2026, 11, 1, 15), sender: "Priya Raman <priya@northwind.example>",
    subject: "Interview invitation: Platform Lead at Northwind Robotics",
    body: "We would like to schedule an interview with you. Please share your availability.",
  };

  it("an interview mail records an unscheduled round, and the invite that follows in the thread fills it in", () => {
    seed();
    const db = temp.db();
    recordInboxMessages(mailbox, [interviewMail], { db });
    const [round] = listInterviewRounds({ gigKey: KEY }, { db });
    expect(round).toMatchObject({ type: "other", startsAt: null, source: "mail", evidence: "mail:m1", externalUid: "mail-thread:t1", people: [{ name: "Priya Raman", email: "priya@northwind.example" }] });
    expect(stage(KEY)).toBe("interview");
    expect(listStageHistory({ gigKey: KEY }, { db }).at(-1)).toMatchObject({ learnedFrom: "mail", evidence: "mail:m1" });

    recordInboxMessages(mailbox, [{
      id: "m2", threadId: "t1", receivedAt: Date.UTC(2026, 11, 2, 15), sender: "Priya Raman <priya@northwind.example>",
      subject: "Invitation: Platform Lead conversation", body: "Calendar invitation attached.",
      calendar: ics(["UID:evt-9@calendar.example", "DTSTART;TZID=America/Chicago:20261210T093000", "SUMMARY:Recruiter call",
        "ORGANIZER;CN=Priya Raman:mailto:priya@northwind.example", `ATTENDEE:mailto:${mailbox}`, "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij"]),
    }], { db });
    const rounds = listInterviewRounds({ gigKey: KEY }, { db });
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({
      id: round!.id, type: "recruiter", startsAt: "2026-12-10T15:30:00.000Z", timeZone: "America/Chicago", externalUid: "evt-9@calendar.example",
      link: "https://meet.google.com/abc-defg-hij", evidence: "mail:m2", people: [{ name: "Priya Raman", email: "priya@northwind.example" }],
    });
  });

  it("an invite that names the company and role creates the round on its own, and reading it again changes nothing", () => {
    seed();
    const db = temp.db();
    const message = {
      id: "m5", threadId: "t5", receivedAt: Date.UTC(2026, 11, 3, 15), sender: "calendar-notification@calendar.example",
      subject: "Invitation: Data Engineer panel", body: "You have been invited to an event.",
      calendar: ics(["UID:evt-5@calendar.example", "DTSTART:20261214T170000Z", "DTEND:20261214T180000Z", "SUMMARY:Panel interview - Data Engineer - Kestrel Analytics"]),
    };
    recordInboxMessages(mailbox, [message], { db });
    const [round] = listInterviewRounds({ gigKey: OTHER }, { db });
    expect(round).toMatchObject({ type: "panel", startsAt: "2026-12-14T17:00:00.000Z", timeZone: "UTC", source: "calendar" });
    expect(stage(OTHER)).toBe("interview");
    updateRound(round!.id, { startsAt: "2026-12-15T09:00", timeZone: "Europe/Berlin" }, {}, { db });
    recordInboxMessages(mailbox, [message], { db });
    expect(listInterviewRounds({ gigKey: OTHER }, { db })[0]).toMatchObject({ startsAt: "2026-12-15T08:00:00.000Z", timeZone: "Europe/Berlin" });
  });

  it("records no round for an invite that matches no application", () => {
    seed();
    const db = temp.db();
    recordInboxMessages(mailbox, [{
      id: "m6", threadId: "t6", receivedAt: Date.UTC(2026, 11, 3, 15), sender: "someone@elsewhere.example", subject: "Invitation: lunch", body: "Lunch?",
      calendar: ics(["UID:evt-6@calendar.example", "DTSTART:20261214T170000Z", "SUMMARY:Lunch"]),
    }], { db });
    expect(listInterviewRounds({}, { db })).toEqual([]);
  });
});

describe("debrief", () => {
  it("records how it went and what was asked; answered questions go to answer memory", () => {
    seed();
    const db = temp.db();
    rememberAnswer({ topic: "why this company", question: "Why this company?", answer: "The written form answer." }, { db });
    const round = addRound(KEY, { type: "technical", startsAt: "2026-12-10T15:30:00Z", timeZone: "UTC" }, {}, { db }).round;
    const result = recordDebrief(round.id, {
      notes: "Went well; they care about on-call load.",
      questions: [
        { question: "How would you shard the job queue?", answer: "By tenant id, with a rebalancer." },
        { question: "Why this company?", answer: "Robotics at warehouse scale." },
        { question: "What is your notice period?", answer: "Four weeks.", topic: "Notice period" },
        { question: "Describe a production incident you led." },
      ],
    }, { db, now: at(500) });
    expect(result.round).toMatchObject({ notes: "Went well; they care about on-call load.", debriefedAt: at(500), outcome: null });
    expect(result.round.questions.map((q) => [q.question, q.answer, q.answerTopic])).toEqual([
      ["How would you shard the job queue?", "By tenant id, with a rebalancer.", "interview-would-shard-job-queue"],
      ["Why this company?", "Robotics at warehouse scale.", "interview-why-company"],
      ["What is your notice period?", "Four weeks.", "notice-period"],
      ["Describe a production incident you led.", null, null],
    ]);
    expect(result.remembered).toEqual(["interview-would-shard-job-queue", "interview-why-company", "notice-period"]);
    const recalled = recallAnswers("shard the queue", { db });
    expect(recalled[0]).toMatchObject({ topic: "interview-would-shard-job-queue", answer: "By tenant id, with a rebalancer.", category: "interview" });
    expect(recalled[0]!.source).toBe(`interview round ${round.id} (technical on 2026-12-10) for ${KEY}`);
    // The written form answer of the same wording is still there.
    expect(recallAnswers("why company", { db }).map((a) => a.answer).sort()).toEqual(["Robotics at warehouse scale.", "The written form answer."]);
    expect(interviewAnswerTopic("Why this company?")).toBe("interview-why-company");
  });

  it("a later debrief adds an answer to a question, keeps the first debrief time, and an outcome of rejected closes the application", () => {
    seed();
    const db = temp.db();
    const round = addRound(KEY, { type: "panel" }, {}, { db }).round;
    recordDebrief(round.id, { questions: [{ question: "Describe a production incident you led." }] }, { db, now: at(10) });
    const again = recordDebrief(round.id, { outcome: "rejected", questions: [{ question: "describe a production incident you led.", answer: "The 2024 queue outage." }] }, { db, now: at(20) });
    expect(again.round.questions).toHaveLength(1);
    expect(again.round.questions[0]).toMatchObject({ answer: "The 2024 queue outage." });
    expect(again.round).toMatchObject({ debriefedAt: at(10), outcome: "rejected" });
    expect(again.stage).toMatchObject({ to: "rejected" });
    expect(() => recordDebrief(9999, {}, { db })).toThrow(/No interview round/);
  });
});

describe("pipeline", () => {
  const NOW = "2026-12-09T12:00:00.000Z";

  it("lists every active conversation with its next step and date, the applicant's steps first", () => {
    seed();
    const db = temp.db();
    // Platform Lead: one round done and debriefed, the next one upcoming.
    const done = addRound(KEY, { type: "recruiter", startsAt: "2026-12-01T16:00:00Z", timeZone: "America/Chicago", outcome: "advanced" }, {}, { db }).round;
    recordDebrief(done.id, { notes: "Good call." }, { db, now: "2026-12-01T18:00:00.000Z" });
    const upcoming = addRound(KEY, { type: "technical", startsAt: "2026-12-10T09:30", timeZone: "America/Chicago", people: [{ name: "Dana Whitfield" }] }, {}, { db }).round;
    // Data Engineer: a round that already happened and was not written up.
    const past = addRound(OTHER, { type: "hiring-manager", startsAt: "2026-12-08T15:00:00Z", timeZone: "UTC" }, {}, { db }).round;
    // SRE: at screen with no round on file.
    setApplicationStage("exampleboard:sre", "screen", { source: "manual", at: "2026-12-05T10:00:00.000Z" }, { db });

    const pipeline = listPipeline({ db, now: NOW });
    expect(pipeline.map((p) => [p.gigKey, p.stage, p.nextStep.kind, p.nextStep.at, p.nextStep.timeZone, p.nextStep.roundId])).toEqual([
      [KEY, "interview", "attend", "2026-12-10T15:30:00.000Z", "America/Chicago", upcoming.id],
      [OTHER, "interview", "debrief", "2026-12-08T15:00:00.000Z", "UTC", past.id],
      ["exampleboard:sre", "screen", "next-round", "2026-12-05T10:00:00.000Z", null, null],
    ]);
    expect(pipeline[0]).toMatchObject({ title: "Platform Lead", company: "Northwind Robotics", nextStep: { label: "Attend the technical round with Dana Whitfield" } });
    expect(pipeline[0]!.rounds).toHaveLength(2);
    expect(pipeline[1]!.nextStep.label).toBe("Record how the hiring manager round went");

    recordDebrief(past.id, { notes: "Fine." }, { db, now: NOW });
    expect(listPipeline({ db, now: NOW }).find((p) => p.gigKey === OTHER)?.nextStep).toMatchObject({ kind: "await-reply", label: "Waiting to hear back after the hiring manager round", roundId: past.id });
  });

  it("includes an open application with an unscheduled round and an offer; leaves out closed and plain applied ones", () => {
    seed();
    const db = temp.db();
    expect(listPipeline({ db, now: NOW })).toEqual([]);
    const unscheduled = addRound(KEY, { type: "other" }, { source: "mail" }, { db, now: "2026-12-07T09:00:00.000Z" }).round;
    setApplicationStage(OTHER, "offer", { source: "manual", at: "2026-12-06T09:00:00.000Z" }, { db });
    addRound("exampleboard:sre", { type: "panel" }, {}, { db });
    setApplicationStage("exampleboard:sre", "rejected", { source: "manual" }, { db });
    expect(listPipeline({ db, now: NOW }).map((p) => [p.gigKey, p.nextStep.kind, p.nextStep.at, p.nextStep.roundId])).toEqual([
      [KEY, "schedule", "2026-12-07T09:00:00.000Z", unscheduled.id],
      [OTHER, "respond-offer", "2026-12-06T09:00:00.000Z", null],
    ]);
  });
});
