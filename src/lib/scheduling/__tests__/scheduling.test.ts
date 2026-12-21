import { recordInteraction, upsertCompany } from "../../store/people.js";
import { describe, expect, it, vi } from "vitest";
import { listDailyActions } from "../../daily/actions.js";
import { recordApplication } from "../../store/applications.js";
import { recordScan } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { listInterviewRounds } from "../../store/interview-rounds.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { importTrackerRows } from "../../trackers/import.js";
import type { Config } from "../../types.js";
import { recordConfirmedBooking } from "../booking.js";
import { getSchedulingRequest, listSchedulingRequests } from "../requests.js";
import { runSchedulingReview, sendSchedulingReply } from "../send.js";

const temp = useTempDb("scheduling");
const account = "owner@example.test";
const recruiter = "recruiter@northwind.example";
const threadId = "mail-thread-1";
const key = "exampleboard:platform";
const message = {
  id: "message-1", threadId, receivedAt: Date.parse(at(5)), sender: recruiter,
  subject: "Northwind Robotics Platform Lead",
  body: "Could you share your availability for a technical interview?",
};
const source = { id: "work-mail", kind: "gmail-digest" as const, enabled: true };
const config: Config = {
  sources: [source],
  groups: [],
  profile: { name: "Applicant", roles: [], skills: [], timezone: "UTC" },
  applyProfile: {
    email: account,
    bookingUrl: "https://booking.example/default",
    meetingBookingUrls: { technical: "https://other-provider.example/technical" },
  },
};

function seedMail() {
  const db = temp.db();
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{
    sourceId: "exampleboard", externalId: "platform", title: "Platform Lead", company: "Northwind Robotics",
    url: "https://northwind.example/jobs/platform-lead",
  }] }], { db });
  recordApplication({
    gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0),
  }, { db });
  recordInboxMessages(account, [message], { db }, source.id);
  return db;
}

function fakeMail(replied = false) {
  const db = temp.db();
  const deliver = vi.fn(async () => "delivery-1");
  const prepareDelivery = vi.fn(async () => deliver);
  const readThread = vi.fn(async () => ({ original: { id: message.id }, replied }));
  return { db, getConfig: () => config, prepareDelivery, readThread, deliver };
}

const now = Date.parse(at(10));

describe("scheduling review", () => {
  it("stops an approved reply after the company is marked scam", async () => {
    const db = seedMail();
    const mail = fakeMail();
    await runSchedulingReview(config, mail, now);
    const request = listSchedulingRequests({ db })[0]!;
    const company = upsertCompany({ name: "Northwind Robotics" }, { db });
    recordInteraction({ companyId: company.id, kind: "fact", summary: "scam", source: "owner" }, { db });
    expect(await sendSchedulingReply(request.id, { mode: "on-approval", approvedDraft: request.draft! }, mail)).toBe("policy");
    expect(mail.deliver).not.toHaveBeenCalled();
  });
  it("queues a type-specific draft on Today with no delivery by default", async () => {
    const db = seedMail();
    const mail = fakeMail();
    await runSchedulingReview(config, mail, now);
    const request = listSchedulingRequests({ db })[0]!;
    expect(request).toMatchObject({ meetingType: "technical", state: "drafted", gigKey: key });
    expect(request.draft).toContain("https://other-provider.example/technical");
    expect(mail.deliver).not.toHaveBeenCalled();
    const reviews = listDailyActions({
      groupId: "default", lines: [{ id: "default", label: "Default" }], now: new Date(at(10)), schedulingApproval: true,
    }, { db });
    expect(reviews.filter((item) => item.kind === "reply")).toMatchObject([
      { scheduling: { id: request.id, draft: request.draft } },
    ]);
  });

  it("suppresses a draft if the applicant replied in Sent, even if the sweep missed it", async () => {
    const db = seedMail();
    await runSchedulingReview(config, fakeMail(true), now);
    expect(listSchedulingRequests({ db }, true)).toMatchObject([{ state: "answered", draft: null }]);
  });

  it("uses imported board reply evidence and only offers future proposed times", async () => {
    const db = temp.db();
    const row = { company: "Northwind Robotics", title: "VP Engineering", stageLabel: "Accepted",
      applicationUrl: "https://wellfound.com/jobs/applications/700200102-4200102" };
    const thread = { lastInboundAt: at(5), replied: false, inboundText: message.body, sender: recruiter };
    importTrackerRows("wellfound", { rows: [{ ...row, thread }] }, { db });
    const proposed = { ...config, applyProfile: { email: account, proposedMeetingTimes: [at(5), at(15)] } };
    await runSchedulingReview(proposed, { db }, now);
    const [request] = listSchedulingRequests({ db });
    expect(request).toMatchObject({ channel: "board", state: "drafted" });
    expect(request?.draft).toContain("09:15:00 GMT");
    expect(request?.draft).not.toContain("09:05:00 GMT");
    importTrackerRows("wellfound", { rows: [{ ...row, thread: { ...thread, replied: true } }] }, { db });
    await runSchedulingReview(proposed, { db }, now);
    expect(listSchedulingRequests({ db }, true)).toMatchObject([{ state: "answered", draft: null }]);
  });

  it("does not draft mail when the thread cannot be verified", async () => {
    const db = seedMail();
    const mail = fakeMail();
    mail.readThread.mockRejectedValue(new Error("offline"));
    await runSchedulingReview(config, mail, now);
    expect(listSchedulingRequests({ db })).toMatchObject([{ state: "pending", draft: null }]);
  });

  it("turns a confirmation into one dated interview round with the meeting link", () => {
    const db = seedMail();
    const request = listSchedulingRequests({ db })[0]!;
    const confirmation = { requestId: request.id, startsAt: at(30), link: "https://meeting.example/round" };
    recordConfirmedBooking(confirmation, { db });
    recordConfirmedBooking({ ...confirmation, startsAt: at(35) }, { db });
    expect(listInterviewRounds({ gigKey: key }, { db })).toMatchObject([
      { type: "technical", startsAt: at(35), link: confirmation.link },
    ]);
    expect(getSchedulingRequest(request.id, { db })?.state).toBe("answered");
  });
});

describe("scheduling delivery", () => {
  it("checks policy and the kill switch, and sends an identical approved draft once with a log", async () => {
    const db = seedMail();
    const mail = fakeMail();
    await runSchedulingReview(config, mail, now);
    const request = listSchedulingRequests({ db })[0]!;
    const intent = { mode: "on-approval" as const, approvedDraft: request.draft! };

    expect(await sendSchedulingReply(request.id, { ...intent, approvedDraft: "different draft" }, mail)).toBe("draft-changed");
    expect(await sendSchedulingReply(request.id, intent, {
      ...mail, getConfig: () => ({ ...config, schedulingPolicy: { mode: "manual" } }),
    })).toBe("policy");
    expect(await sendSchedulingReply(request.id, intent, {
      ...mail, getConfig: () => ({ ...config, autoFire: { killSwitch: true, rules: [] } }),
    })).toBe("policy");
    expect(mail.prepareDelivery).not.toHaveBeenCalled();
    const results = await Promise.all([sendSchedulingReply(request.id, intent, mail), sendSchedulingReply(request.id, intent, mail)]);
    expect(results).toEqual(expect.arrayContaining(["sent", "unavailable"]));
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT result, mode FROM scheduling_send_log").all()).toEqual([{ result: "sent", mode: "on-approval" }]);
  });

  it.each([{ autoSenders: [recruiter] }, { autoStages: ["applied"] }])("sends automatically only for a matching configured rule %j", async (rule) => {
    const db = seedMail();
    const configured = { ...config, schedulingPolicy: { mode: "auto" as const, ...rule } };
    const mail = fakeMail();
    const noMatch = { ...configured, schedulingPolicy: { mode: "auto" as const, autoSenders: ["other@northwind.example"] } };
    await runSchedulingReview(noMatch, { ...mail, getConfig: () => noMatch }, now);
    expect(mail.deliver).not.toHaveBeenCalled();
    await runSchedulingReview(configured, { ...mail, getConfig: () => configured }, now);
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(listSchedulingRequests({ db }, true)).toMatchObject([{ state: "sent" }]);
  });

  it("preserves delivery uncertainty and never retries an ambiguous send", async () => {
    const db = seedMail();
    const mail = fakeMail();
    mail.deliver.mockRejectedValue(new Error("connection reset after request"));
    await runSchedulingReview(config, mail, now);
    const request = listSchedulingRequests({ db })[0]!;
    const intent = { mode: "on-approval" as const, approvedDraft: request.draft! };
    expect(await sendSchedulingReply(request.id, intent, mail)).toBe("check-send");
    expect(await sendSchedulingReply(request.id, intent, mail)).toBe("unavailable");
    expect(mail.deliver).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT result FROM scheduling_send_log").all()).toEqual([{ result: "check-send" }]);
  });
});
