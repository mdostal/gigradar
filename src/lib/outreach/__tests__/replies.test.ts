// Scheduling and assessment replies behind the owner's approval (PANT-3743). Everyone here is invented.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAssessmentReplies, sendAssessmentReply } from "../../assessments/replies.js";
import { listSchedulingRequests, listSchedulingSendLog } from "../../scheduling/requests.js";
import { runSchedulingReview, sendSchedulingReply } from "../../scheduling/send.js";
import type { GmailMessage } from "../../sources/gmail-digest-source.js";
import { recordApplication } from "../../store/applications.js";
import { assessmentRequestId, listAssessmentRequests } from "../../store/assessments.js";
import { importIncidents } from "../../store/incident-log.js";
import { ensureGig } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { AssessmentPolicy, Config } from "../../types.js";
import { listDailyActions } from "../../daily/actions.js";
import { approvalNote, chooseReply, heldReplies, latestFor } from "../approval.js";
import { clearMarker, setMarker } from "../marker.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";

const temp = useTempDb("outreach-replies");
const account = "owner@example.test";
const sender = "Robin Example <robin@northwind.example>";
const source = { id: "work-mail", kind: "gmail-digest" as const, enabled: true };
const policy: AssessmentPolicy = { maxMinutes: 90, weekdaysOnly: true };
const now = Date.parse(at(10));

let votum: FakeVotum;
let config: Config;
let thread: GmailMessage[];
let deliver: ReturnType<typeof vi.fn<(message?: { subject?: string; body: string }) => Promise<string>>>;

const mail = (id: string, text: string, labelIds: string[] = []): GmailMessage => ({
  id, labelIds, internalDate: String(Date.parse(at(5))),
  payload: { mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") }, headers: [{ name: "From", value: sender }, { name: "Subject", value: "Platform Lead" }] },
});

beforeEach(async () => {
  votum = await fakeVotum();
  config = {
    sources: [source], groups: [], profile: { name: "Applicant", roles: [], skills: [], timezone: "UTC" },
    applyProfile: { email: account, bookingUrl: "https://booking.example/default" },
    assessmentPolicy: policy,
    outreachApproval: { enabled: true, person: "alice@example.com", ...votum.settings },
  };
  thread = [mail("message-1", "Could you share your availability for an interview?")];
  deliver = vi.fn(async () => "delivery-1");
});
afterEach(() => votum.close());

const io = () => ({
  db: temp.db(), getConfig: () => config,
  prepareDelivery: vi.fn(async () => deliver),
  readThread: vi.fn(async () => ({ original: thread[0]!, messages: thread, replied: thread.some((m) => m.labelIds?.includes("SENT")) })),
});

function seed(body: string) {
  const db = temp.db();
  const { key } = ensureGig({ sourceId: "board", externalId: "lead", title: "Platform Lead", company: "Northwind Robotics", url: "https://northwind.example/jobs/lead" }, { db });
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0) }, { db });
  recordInboxMessages(account, [{ id: "message-1", threadId: "thread-1", receivedAt: Date.parse(at(5)), sender, subject: "Northwind Robotics Platform Lead", body }], { db }, source.id);
}

const flows = {
  scheduling: {
    seed: () => seed("Could you share your availability for a technical interview?"),
    review: () => runSchedulingReview(config, io(), now),
    row: () => listSchedulingRequests({ db: temp.db() }, true)[0]!,
    state: () => flows.scheduling.row().state as string | null,
    idle: "drafted",
    async approve() { const { id, draft } = flows.scheduling.row(); return sendSchedulingReply(id, { mode: "on-approval", approvedDraft: draft! }, io()); },
  },
  assessment: {
    seed: () => seed("Please complete the quiz within 48 hours. The quiz has a 3 hour time limit, must be completed in one sitting, and there is no going back between sections."),
    review: () => runAssessmentReplies(config, io()),
    row: () => listAssessmentRequests({ db: temp.db(), policy })[0]!,
    state: () => flows.assessment.row().replyState as string | null,
    idle: null,
    async approve() { const row = flows.assessment.row(); return sendAssessmentReply(assessmentRequestId(row.source, row.key), { mode: "on-approval", approvedDraft: row.draft! }, io()); },
  },
};

describe.each(["scheduling", "assessment"] as const)("%s replies while approval is on", (name) => {
  const flow = flows[name];
  const auto = () => { config = { ...config, schedulingPolicy: { mode: "auto", autoSenders: ["robin@northwind.example"] } }; };
  beforeEach(async () => { flow.seed(); await flow.review(); });

  it("asks instead of sending, and the next review sends what the owner approved, once", async () => {
    expect(await flow.approve()).toBe("waiting");
    expect(await flow.approve()).toBe("waiting");
    expect(votum.only().message).toMatchObject({ channel: "email", account, to: ["robin@northwind.example"], subject: "Platform Lead", body: flow.row().draft });
    // Votum shows and logs this id, so no mail key is in it.
    const { subjectId } = JSON.parse(String(temp.db().prepare("SELECT opening FROM outreach_messages").get()!.opening));
    expect(subjectId).toMatch(name === "scheduling" ? /^gigradar:scheduling:\d+$/ : /^gigradar:assessment:[0-9a-f]{24}$/);
    await flow.review();
    expect(deliver).not.toHaveBeenCalled();

    votum.answer("approve");
    await flow.review();
    expect(deliver.mock.calls).toEqual([[votum.only().message]]);
    expect(flow.state()).toBe("sent");
    expect(votum.only().result).toMatchObject({ outcome: "sent", reference: "delivery-1" });
    await flow.review();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("asks in auto mode too", async () => {
    auto();
    await flow.review();
    expect(votum.ballots.size).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    votum.answer("approve");
    await flow.review();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("sends nothing when the owner refuses, and does not ask again by itself", async () => {
    auto();
    await flow.review();
    votum.answer("reject", "I will call them");
    await flow.review();
    await flow.review();
    expect(await flow.approve()).toBe("refused");
    expect([votum.ballots.size, deliver.mock.calls.length, flow.state()]).toEqual([1, 0, flow.idle]);

    // Switching the setting off must not send what was refused.
    config = { ...config, outreachApproval: undefined };
    await flow.review();
    expect(deliver).not.toHaveBeenCalled();
  });

  const off = () => { config = { ...config, outreachApproval: undefined }; };
  const id = () => Number(temp.db().prepare("SELECT MAX(id) AS id FROM outreach_messages").get()!.id);

  it.each([
    ["waiting", () => {}],
    ["approved", () => { votum.answer("approve"); votum.state.stopped = true; }],
    ["refused", () => { votum.answer("reject", "Not now"); }],
    ["ended", () => { votum.only().over = "no-answer"; }],
  ])("keeps a %s reply held after switching off, until the owner releases it", async (state, happens) => {
    auto();
    await flow.review();
    happens();
    await flow.review();
    expect(heldReplies({ db: temp.db() })).toMatchObject([{ state }]);

    off();
    const calls = votum.calls.length;
    await flow.review();
    await flow.review();
    // Approving on Today is not the owner's explicit word on a held reply.
    expect(await flow.approve()).toBe("held");
    expect([deliver.mock.calls.length, flow.state(), votum.calls.length]).toEqual([0, flow.idle, calls]);

    expect(chooseReply(id(), "release", false, { db: temp.db() })).toContain("is released");
    expect(heldReplies({ db: temp.db() })).toEqual([]);
    await flow.review();
    expect([deliver.mock.calls.length, flow.state()]).toEqual([1, "sent"]);
  });

  it("never sends a dropped reply, on or off, until the owner takes that back", async () => {
    auto();
    const on = config;
    await flow.review();
    off();
    chooseReply(id(), "drop", false, { db: temp.db() });
    expect(heldReplies({ db: temp.db() })).toEqual([]);
    await flow.review();
    expect(await flow.approve()).toBe("dropped");
    config = on;
    votum.answer("approve");
    await flow.review();
    expect(deliver).not.toHaveBeenCalled();
    chooseReply(id(), "release", true, { db: temp.db() });
    await flow.review();
    expect([deliver.mock.calls.length, votum.only().used]).toEqual([1, true]);
  });

  it("holds a released reply again when approval was on once more", async () => {
    auto();
    const on = config;
    await flow.review();
    expect(() => chooseReply(id(), "release", true, { db: temp.db() })).toThrow("only your approval in Votum");
    chooseReply(id(), "release", false, { db: temp.db() });
    setMarker(on.outreachApproval!, { db: temp.db() });
    await flow.review();
    clearMarker({ db: temp.db() });
    off();
    await flow.review();
    expect([deliver.mock.calls.length, await flow.approve()]).toEqual([0, "held"]);
  });

  it("sends a reply made after the switch by the reply policy, as before", async () => {
    auto();
    off();
    await flow.review();
    expect([deliver.mock.calls, votum.calls]).toEqual([[[]], []]);
  });

  it("sends nothing when the setting vanished from the config, or the mark can't be read", async () => {
    auto();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const on = config;
    setMarker(on.outreachApproval!, { db: temp.db() });
    off();
    await flow.review();
    expect(warn.mock.calls.flat().join()).toContain("npm run outreach:approval -- on");
    await expect(flow.approve()).rejects.toThrow("the setting is missing or off");
    temp.db().prepare("UPDATE outreach_approval_marker SET setting = '?'").run();
    for (config of [config, on]) {
      await flow.review();
      await expect(flow.approve()).rejects.toThrow("can't read");
    }
    expect([deliver.mock.calls.length, votum.calls.length, flow.state()]).toEqual([0, 0, flow.idle]);
    warn.mockRestore();
  });

  it("does not send when the setting vanishes between the release and the send", async () => {
    setMarker(config.outreachApproval!, { db: temp.db() });
    await flow.approve();
    votum.answer("approve");
    votum.trap(/use$/, { status: 200, json: { message: votum.only().message, threadId: "thread-1", usedAt: "2026-01-01T00:00:00Z" } }, { run: off });
    expect(await flow.approve()).toBe("not-released");
    expect([deliver.mock.calls.length, flow.state()]).toEqual([0, flow.idle]);
  });

  it("waits while a check fails after the approval, and sends once it passes", async () => {
    auto();
    await flow.review();
    votum.answer("approve");
    // It starts to fail between the look and the use.
    votum.trap(/^GET/, { status: 200, json: { ballotId: votum.only().id, subjectHash: votum.only().subjectHash, mode: "live", state: "decided", outcome: true } },
      { run: () => { votum.only().failing = "check-failed"; } });
    await flow.review();
    const row = () => latestFor(name, name === "scheduling" ? String(flows.scheduling.row().id) : assessmentRequestId(flows.assessment.row().source, flows.assessment.row().key), { db: temp.db() });
    expect(row()).toMatchObject({ state: "approved", reason: "check-failed" });
    await flow.review();
    expect(row()).toMatchObject({ state: "waiting", reason: "check-failed" });
    expect([deliver.mock.calls.length, flow.state(), votum.ballots.size]).toEqual([0, flow.idle, 1]);
    votum.only().failing = null;
    await flow.review();
    expect([deliver.mock.calls.length, flow.state(), votum.ballots.size]).toEqual([1, "sent", 1]);
  });

  it("asks again about the new conversation when somebody wrote meanwhile", async () => {
    auto();
    await flow.review();
    votum.answer("approve");
    thread = [...thread, mail("message-2", "Friday would be best.")];
    await flow.review();
    expect(deliver).not.toHaveBeenCalled();
    expect([...votum.ballots.values()].map((ballot) => ballot.over)).toEqual(["superseded", null]);
  });

  it.each(["before", "during"])("asks the owner again when the conversation changed %s the use of an approved reply", async (when) => {
    await flow.approve();
    const change = () => { thread = [...thread, mail("message-2", "Friday would be best.")]; };
    votum.answer("approve");
    if (when === "before") change();
    else {
      votum.trap(/^GET/, { status: 200, json: { ballotId: votum.only().id, subjectHash: votum.only().subjectHash, mode: "live", state: "decided", outcome: true } }, { run: change });
      await flow.review();
      expect(votum.only().over).toBe("thread-changed");
    }
    await flow.review();
    const [old, now] = [...votum.ballots.values()];
    expect([votum.ballots.size, old!.used, now!.answer, deliver.mock.calls.length, flow.state()]).toEqual([2, false, null, 0, flow.idle]);
    expect(temp.db().prepare("SELECT state FROM outreach_messages ORDER BY id").all().map((row) => row.state)).toEqual(["ended", "waiting"]);
    await flow.review();
    expect(votum.ballots.size).toBe(2);
    votum.answer("approve");
    await flow.review();
    expect([deliver.mock.calls.length, now!.used, old!.used]).toEqual([1, true, false]);
  });

  it("asks once for every change when the conversation goes back and forth, and sends only on the newest approval", async () => {
    await flow.approve();
    votum.answer("approve");
    const before = thread;
    const after = [...thread, mail("message-2", "Wrong thread, sorry.")];
    let asked = 1;
    for (const now of [after, before, after, before]) {
      thread = now;
      await flow.review();
      await flow.review();
      asked += 1;
      expect([votum.ballots.size, deliver.mock.calls.length, flow.state()]).toEqual([asked, 0, flow.idle]);
      expect(temp.db().prepare("SELECT COUNT(*) AS n FROM outreach_messages WHERE state = 'waiting'").get()!.n).toBe(1);
      // An answer that comes in for an older state must not count.
      if (now === after) votum.answer("approve");
    }
    votum.answer("approve");
    await flow.review();
    const used = [...votum.ballots.values()].map((ballot) => ballot.used);
    expect([deliver.mock.calls.length, flow.state(), used]).toEqual([1, "sent", [false, false, false, false, true]]);
  });

  it("asks again when Votum refused the use because of a message that is gone by now", async () => {
    await flow.approve();
    votum.answer("approve");
    const before = thread;
    votum.trap(/^GET/, { status: 200, json: { ballotId: votum.only().id, subjectHash: votum.only().subjectHash, mode: "live", state: "decided", outcome: true } },
      { run: () => { thread = [...thread, mail("message-2", "One more thing")]; } });
    await flow.review();
    expect(votum.only().over).toBe("thread-changed");
    thread = before;
    await flow.review();
    await flow.review();
    expect([votum.ballots.size, deliver.mock.calls.length]).toEqual([2, 0]);
    votum.answer("approve");
    await flow.review();
    expect([votum.ballots.size, deliver.mock.calls.length, flow.state()]).toEqual([2, 1, "sent"]);
  });

  it("says that a request which ended needs attention, and does not file it again by itself", async () => {
    await flow.approve();
    votum.only().over = "approval-expired";
    await flow.review();
    await flow.review();
    const { source_ref: ref } = temp.db().prepare("SELECT source_ref FROM outreach_messages").get()!;
    expect(approvalNote(name, String(ref), { db: temp.db() })).toMatchObject({ state: "ended", needsAttention: expect.stringContaining("approval-expired") });
    expect([votum.ballots.size, deliver.mock.calls.length]).toEqual([1, 0]);
    const today = listDailyActions({ groupId: "line", lines: [{ id: "line", label: "Work" }], assessmentPolicy: policy, timezone: "UTC", now: new Date(now) }, { db: temp.db() });
    expect(JSON.stringify(today)).toContain("approval-expired");
  });

  it("does not send when a message arrives between the check and the use", async () => {
    await flow.approve();
    votum.answer("approve");
    votum.trap(/^GET/, { status: 200, json: { ballotId: votum.only().id, subjectHash: votum.only().subjectHash, mode: "live", state: "decided", outcome: true } },
      { run: () => { thread = [...thread, mail("message-2", "One more thing")]; } });
    expect(await flow.approve()).toBe("not-released");
    expect([deliver.mock.calls.length, flow.state(), votum.only().over]).toEqual([0, flow.idle, "thread-changed"]);
  });

  it("sends nothing on a shadow approval, or when Votum is stopped or down", async () => {
    await flow.approve();
    votum.answer("approve");
    votum.state.mode = "shadow";
    expect(await flow.approve()).toBe("ended");
    votum.state.mode = "live";
    expect(await flow.approve()).toBe("waiting");
    votum.answer("approve");
    votum.state.stopped = true;
    expect(await flow.approve()).toBe("not-released");
    await votum.stop();
    await expect(flow.approve()).rejects.toThrow("can't be reached");
    expect([deliver.mock.calls.length, flow.state()]).toEqual([0, flow.idle]);
  });

  it("marks a lost answer to the use, and a lost send, as unknown and never tries again", async () => {
    auto();
    await flow.review();
    votum.answer("approve");
    votum.trap(/use$/, "hang-up");
    await flow.review();
    expect([flow.state(), deliver.mock.calls.length, votum.only().result?.outcome]).toEqual(["check-send", 0, "unknown"]);
    await flow.review();
    expect(votum.calls.filter((call) => call.endsWith("/use"))).toHaveLength(1);
  });

  it("marks a send that Gmail never confirmed as unknown", async () => {
    await flow.approve();
    votum.answer("approve");
    deliver.mockRejectedValueOnce(new Error("socket closed"));
    expect(await flow.approve()).toBe("check-send");
    await flow.review();
    expect([deliver.mock.calls.length, votum.only().result?.outcome]).toEqual([1, "unknown"]);
  });

  it("obeys a kill switch that is set before or during the release", async () => {
    await flow.approve();
    votum.answer("approve");
    const on = config;
    const killed = { ...on, autoFire: { killSwitch: true, rules: [] } };
    config = killed;
    await flow.review();
    expect(await flow.approve()).toBe("policy");
    expect(votum.only().used).toBe(false);

    config = on;
    votum.trap(/use$/, { status: 200, json: { message: votum.only().message, threadId: "thread-1", usedAt: "2026-01-01T00:00:00Z" } }, { run: () => { config = killed; } });
    expect(await flow.approve()).toBe("not-released");
    expect([deliver.mock.calls.length, votum.only().result?.outcome]).toEqual([0, "failed"]);
  });

  it("does not send when the setting is switched while it works", async () => {
    await flow.approve();
    votum.answer("approve");
    votum.trap(/^GET/, { status: 200, json: { ballotId: votum.only().id, subjectHash: votum.only().subjectHash, mode: "live", state: "decided", outcome: true } },
      { run: () => { config = { ...config, outreachApproval: undefined }; } });
    expect(await flow.approve()).toBe("unavailable");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("never asks Votum while the setting is off", async () => {
    config = { ...config, outreachApproval: { ...config.outreachApproval!, enabled: false } };
    expect(await flow.approve()).toBe("sent");
    expect(deliver.mock.calls).toEqual([[]]);
    expect(votum.calls).toEqual([]);
  });
});

describe.each(["scheduling", "assessment"] as const)("%s replies to a sender that is not one address", (name) => {
  const flow = flows[name];
  const marked = "scam@evil.example";
  beforeEach(async () => {
    config = { ...config, schedulingPolicy: { mode: "auto", autoSenders: ["robin@northwind.example", marked] } };
    flow.seed();
    importIncidents(JSON.stringify({ id: "mark", occurredAt: at(0), channel: "email", type: "fake-job", verdict: "scam", claimedPerson: marked }), { db: temp.db() });
  });
  const from = (value: string) => temp.db().prepare(`UPDATE ${name}_requests SET sender = ?`).run(value);

  describe.each(["on", "off"])("with approval %s", (setting) => {
    beforeEach(() => { if (setting === "off") config = { ...config, outreachApproval: undefined }; });

    it.each([`Robin <robin@northwind.example> <${marked}>`, `robin@northwind.example, ${marked}`, `Robin <robin@northwind.example>, <${marked}>`, `"Robin" <robin@northwind.example>\r\nBcc: ${marked}`])(
      "asks and sends nothing for %j", async (value) => {
        from(value);
        await flow.review();
        await flow.review();
        expect([votum.calls, deliver.mock.calls]).toEqual([[], []]);
      });

    it("goes by the address that gets the mail, not by the name in front of it", async () => {
      from(`"robin@northwind.example" <${marked}>`);
      await flow.review();
      expect([votum.calls, deliver.mock.calls]).toEqual([[], []]);
    });
  });
});

it("gives up on a Votum that takes the use and never answers, and never asks for it again", async () => {
  const flow = flows.scheduling;
  flow.seed();
  await flow.review();
  await flow.approve();
  votum.answer("approve");
  votum.trap(/use$/, "silent");
  const start = Date.now();
  await flow.review();
  expect(Date.now() - start).toBeLessThan(40_000);
  await flow.review();
  expect([flow.state(), deliver.mock.calls.length, votum.only().result?.outcome]).toEqual(["check-send", 0, "unknown"]);
  expect(votum.calls.filter((call) => call.endsWith("/use"))).toHaveLength(1);
}, 90_000);

it("keeps a line in the send log for a refused release", async () => {
  const flow = flows.scheduling;
  flow.seed();
  await flow.review();
  await flow.approve();
  votum.answer("approve");
  votum.state.stopped = true;
  await flow.approve();
  expect(listSchedulingSendLog(flow.row().id, { db: temp.db() })).toMatchObject([{ mode: "on-approval", result: "not-released: stopped" }]);
});
