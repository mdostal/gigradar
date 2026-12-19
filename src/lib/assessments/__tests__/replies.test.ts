// PANT-1966: the drafted reply to a declined assessment goes out only under
// the reply approval policy. All mail, people and companies are invented.
import { describe, expect, it, vi } from "vitest";
import { listDailyActions } from "../../daily/actions.js";
import { listStageHistory, recordApplication } from "../../store/applications.js";
import { assessmentRequestId, listAssessmentRequests } from "../../store/assessments.js";
import { ensureGig } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { AssessmentPolicy, Config } from "../../types.js";
import { runAssessmentReplies, sendAssessmentReply } from "../replies.js";

const temp = useTempDb("assessment-replies");
const side = "side@example.org";
const source = { id: "side-gmail", kind: "gmail-digest" as const, enabled: true };
const policy: AssessmentPolicy = { maxMinutes: 90, requireConversationFirst: true, weekdaysOnly: true };
const config: Config = {
  sources: [source],
  groups: [],
  profile: { name: "Applicant", roles: [], skills: [], timezone: "UTC" },
  assessmentPolicy: policy,
  schedulingPolicy: { mode: "on-approval" },
};
const QUIZ = "Please complete the quiz within 48 hours. The quiz has a 3 hour time limit, must be completed in one sitting, "
  + "and there is no going back between sections. Anti-cheat monitoring is on.";

function seed(body = QUIZ, receivedAt = "2026-02-03T15:00:00Z") {
  const db = temp.db();
  const { key } = ensureGig({
    sourceId: "board", externalId: "em", title: "Engineering Manager", company: "Invented Widgets", url: "https://invented-widgets.test/jobs/em",
  }, { db });
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-02-01T00:00:00Z" }, { db });
  recordInboxMessages(side, [{
    id: "invite-1", threadId: "thread-1", receivedAt: Date.parse(receivedAt), sender: "Talent <talent@invented-widgets.test>",
    subject: "Engineering Manager at Invented Widgets", body,
  }], { db }, source.id);
  const [row] = listAssessmentRequests({ db, policy });
  if (!row?.draft) throw new Error("fixture invite has no draft");
  return { db, gigKey: key, id: assessmentRequestId(row.source, row.key), draft: row.draft };
}

function fakeMail(cfg: Config = config, replied = false) {
  const deliver = vi.fn(async () => "sent-message-9");
  const prepareDelivery = vi.fn(async () => deliver);
  const readThread = vi.fn(async () => ({ original: { id: "invite-1" }, replied }));
  return { getConfig: () => cfg, prepareDelivery, readThread, deliver };
}

describe("sendAssessmentReply", () => {
  it("sends the approved draft in the invite's own thread from the secondary mailbox and records the decline", async () => {
    const { db, gigKey, id, draft } = seed();
    const mail = fakeMail();
    await expect(sendAssessmentReply(id, { mode: "on-approval", approvedDraft: draft }, { db, ...mail })).resolves.toBe("sent");
    expect(mail.readThread).toHaveBeenCalledWith(source, expect.objectContaining({ account: side, threadId: "thread-1", messageId: "invite-1", draft }), expect.anything());
    expect(mail.deliver).toHaveBeenCalledOnce();
    const [row] = listAssessmentRequests({ db, policy });
    expect(row).toMatchObject({ replyState: "sent", decision: "declined" });
    expect(listStageHistory({ gigKey }, { db }).map((entry) => entry.event)).toContain("declined assessment");
    // Sent once: a second approval finds nothing to send.
    await expect(sendAssessmentReply(id, { mode: "on-approval", approvedDraft: draft }, { db, ...mail })).resolves.toBe("unavailable");
    expect(mail.deliver).toHaveBeenCalledOnce();
  });

  it("sends nothing under the manual policy, the kill switch, or a changed draft", async () => {
    const { db, id, draft } = seed();
    const manual = fakeMail({ ...config, schedulingPolicy: { mode: "manual" } });
    await expect(sendAssessmentReply(id, { mode: "on-approval", approvedDraft: draft }, { db, ...manual })).resolves.toBe("policy");
    const killed = fakeMail({ ...config, autoFire: { killSwitch: true, rules: [] } });
    await expect(sendAssessmentReply(id, { mode: "on-approval", approvedDraft: draft }, { db, ...killed })).resolves.toBe("policy");
    const mail = fakeMail();
    await expect(sendAssessmentReply(id, { mode: "on-approval", approvedDraft: `${draft} edited` }, { db, ...mail })).resolves.toBe("draft-changed");
    for (const fake of [manual, killed, mail]) expect(fake.prepareDelivery).not.toHaveBeenCalled();
  });

  it("marks a thread the owner already answered instead of sending", async () => {
    const answered = seed();
    const replied = fakeMail(config, true);
    await expect(sendAssessmentReply(answered.id, { mode: "on-approval", approvedDraft: answered.draft }, { db: answered.db, ...replied })).resolves.toBe("answered");
    expect(replied.prepareDelivery).not.toHaveBeenCalled();
    expect(listAssessmentRequests({ db: answered.db, policy })[0]?.replyState).toBe("answered");
  });

  it("leaves a failed delivery as check-send and never resends it", async () => {
    const { db, id, draft } = seed();
    const mail = fakeMail();
    mail.deliver.mockRejectedValueOnce(new Error("provider down"));
    await expect(sendAssessmentReply(id, { mode: "on-approval", approvedDraft: draft }, { db, ...mail })).resolves.toBe("check-send");
    await runAssessmentReplies({ ...config, schedulingPolicy: { mode: "auto", autoStages: ["assessment"] } }, { db, ...mail });
    expect(mail.deliver).toHaveBeenCalledOnce();
  });

  it("auto-sends only to listed stages or senders", async () => {
    const { db } = seed();
    const unlisted = fakeMail({ ...config, schedulingPolicy: { mode: "auto", autoSenders: ["someone@else.test"] } });
    await runAssessmentReplies(unlisted.getConfig(), { db, ...unlisted });
    expect(unlisted.deliver).not.toHaveBeenCalled();
    const listed = fakeMail({ ...config, schedulingPolicy: { mode: "auto", autoSenders: ["talent@invented-widgets.test"] } });
    await runAssessmentReplies(listed.getConfig(), { db, ...listed });
    expect(listed.deliver).toHaveBeenCalledOnce();
  });

  it("withdraws the application when the weekday rule's reply is a withdrawal", async () => {
    const withdrawPolicy: AssessmentPolicy = { weekdaysOnly: true, weekendReply: "withdraw" };
    const cfg = { ...config, assessmentPolicy: withdrawPolicy };
    // Friday afternoon, 48 hours: due on Sunday.
    const db = temp.db();
    const { key } = ensureGig({
      sourceId: "board", externalId: "fri", title: "Staff Engineer", company: "Invented Widgets", url: "https://invented-widgets.test/jobs/fri",
    }, { db });
    recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-02-01T00:00:00Z" }, { db });
    recordInboxMessages(side, [{
      id: "invite-2", threadId: "thread-2", receivedAt: Date.parse("2026-02-06T15:00:00Z"), sender: "talent@invented-widgets.test",
      subject: "Staff Engineer at Invented Widgets", body: "Please complete the take-home assessment within 48 hours.",
    }], { db }, source.id);
    const [row] = listAssessmentRequests({ db, policy: withdrawPolicy });
    expect(row?.verdict).toMatchObject({ verdict: "decline", reply: "withdraw" });
    const mail = fakeMail(cfg);
    await expect(sendAssessmentReply(assessmentRequestId(row!.source, row!.key), { mode: "on-approval", approvedDraft: row!.draft! }, { db, ...mail }))
      .resolves.toBe("sent");
    expect(listStageHistory({ gigKey: key }, { db }).at(-1)?.toStage).toBe("withdrawn");
  });
});

describe("Today", () => {
  it("shows the verdict and the approvable draft on the assessment's due action", () => {
    const { db, id, draft } = seed();
    const actions = listDailyActions({
      groupId: "default", lines: [{ id: "default", label: "Default" }], now: new Date("2026-02-04T00:00:00Z"),
      schedulingApproval: true, assessmentPolicy: policy, timezone: "UTC",
    }, { db });
    const action = actions.find((item) => item.assessment);
    expect(action).toMatchObject({
      kind: "deadline",
      title: "Assessment due: decline",
      assessment: { requestId: id, verdict: "decline", draft, canApprove: true, deliveryUncertain: false },
    });
    expect(action?.detail).toMatch(/3 hours is over the 90 minutes maximum/);
  });
});
