// PANT-3180 (#596): a recorded submission closes the gig's apply-queue rows.
// An application recorded by record_application, or learned from the
// employer's "application received" mail, must never leave a queue row
// parked as filled-but-unsent, and the overview must never offer it to be
// sent again. Every gig, company and mailbox here is invented.
import { describe, expect, it } from "vitest";
import { applyOverview } from "../../apply/apply-loop.js";
import { claimNextApplyItem, completeApplyItem, enqueueApplication, getApplyItem, listApplyQueue, reconcileRecordedApplications } from "../apply-queue.js";
import { listApplications, recordApplication } from "../applications.js";
import { ensureGig } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("recorded-submission");
const MAILBOX = "owner@example.test";
const SUBMITTED_AT = "2026-03-02T09:30:00.000Z";

function gig(id = "a"): string {
  return ensureGig(
    { sourceId: "board", externalId: id, title: `Widget Engineer ${id}`, company: "Example Labs", url: `https://example.test/jobs/${id}` },
    { db: t.db() },
  ).key;
}

/** Queues `gigKey` on `platform` and leaves it parked as filled, not sent. */
function parkedFilled(gigKey: string, platform: string, minute: number) {
  const { item } = enqueueApplication(
    { gigKey, platform, url: `https://${platform}.example.test/jobs/${gigKey}`, company: "Example Labs", role: "Widget Engineer" },
    { db: t.db(), now: at(minute) },
  );
  const claimed = claimNextApplyItem({ platform, lane: "lane-1", now: at(minute + 1) }, { db: t.db() });
  expect(claimed?.id).toBe(item.id);
  completeApplyItem(item.id, { status: "filled", lane: "lane-1" }, { db: t.db(), now: at(minute + 2) });
  expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "parked", lastStatus: "filled" });
  return item.id;
}

const record = (gigKey: string, evidence?: string) =>
  recordApplication(
    { gigKey, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: "BambooHR success page", submittedAt: SUBMITTED_AT },
    { db: t.db(), evidence },
  );

describe("record_application closes the gig's queue rows", () => {
  it("moves a filled-but-unsent row to done with the submission time, and the overview stops listing it", () => {
    const key = gig();
    const id = parkedFilled(key, "bamboohr", 0);
    expect(applyOverview({}, { db: t.db(), now: at(10) }).awaitingSend.map((i) => i.gigKey)).toEqual([key]);

    record(key);

    const item = getApplyItem(id, { db: t.db() })!;
    expect(item).toMatchObject({ state: "done", lastStatus: "submitted", needsCheck: false });
    expect(item.lastNote).toContain(`recorded as submitted at ${SUBMITTED_AT}`);
    expect(item.lastNote).toContain("BambooHR success page");
    const overview = applyOverview({}, { db: t.db(), now: at(20) });
    expect(overview.awaitingSend).toEqual([]);
    expect(overview.blocked).toEqual([]);
  });

  it("closes the gig's rows on every platform it was queued on", () => {
    const key = gig();
    const other = gig("b");
    const bamboo = parkedFilled(key, "bamboohr", 0);
    const linkedin = enqueueApplication(
      { gigKey: key, platform: "linkedin-easy-apply", url: "https://linkedin.example.test/jobs/1", role: "Widget Engineer" },
      { db: t.db(), now: at(5) },
    ).item.id;
    const untouched = enqueueApplication(
      { gigKey: other, platform: "bamboohr", url: "https://bamboohr.example.test/jobs/b", role: "Widget Engineer b" },
      { db: t.db(), now: at(6) },
    ).item.id;

    record(key);

    expect(getApplyItem(bamboo, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "submitted" });
    expect(getApplyItem(linkedin, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "submitted" });
    expect(getApplyItem(untouched, { db: t.db() })).toMatchObject({ state: "queued" });
    // Nothing for the recorded gig can be claimed again on either platform.
    expect(claimNextApplyItem({ platform: "linkedin-easy-apply", lane: "lane-2", now: at(30) }, { db: t.db() })).toBeNull();
  });

  it("leaves a running row to its lane, and the overview still never offers it once it parks as filled", () => {
    const key = gig();
    const { item } = enqueueApplication(
      { gigKey: key, platform: "bamboohr", url: "https://bamboohr.example.test/jobs/a", role: "Widget Engineer" },
      { db: t.db(), now: at(0) },
    );
    claimNextApplyItem({ platform: "bamboohr", lane: "lane-1", now: at(1) }, { db: t.db() });

    record(key);
    expect(getApplyItem(item.id, { db: t.db() })).toMatchObject({ state: "running" });

    completeApplyItem(item.id, { status: "filled", lane: "lane-1" }, { db: t.db(), now: at(3) });
    expect(applyOverview({}, { db: t.db(), now: at(4) }).awaitingSend).toEqual([]);
  });

  it("closes rows left open before this fix on the next queue reconcile", () => {
    const key = gig();
    const id = parkedFilled(key, "bamboohr", 0);
    record(key);
    // A row reopened as it was on installs before the fix.
    t.db().prepare("UPDATE apply_queue SET state = 'parked', last_status = 'filled' WHERE id = ?").run(id);
    expect(applyOverview({}, { db: t.db(), now: at(10) }).awaitingSend).toEqual([]);

    expect(reconcileRecordedApplications(at(11), { db: t.db() }).map((i) => i.id)).toEqual([id]);
    expect(getApplyItem(id, { db: t.db() })).toMatchObject({ state: "done", lastStatus: "submitted" });
    expect(reconcileRecordedApplications(at(12), { db: t.db() })).toEqual([]);
  });
});

describe("an 'application received' mail closes a filled-but-unsent row", () => {
  const receipt = (id: string, title: string) => ({
    id, threadId: `thread-${id}`, receivedAt: Date.parse(SUBMITTED_AT),
    sender: "Example Labs Careers <no-reply@example.test>",
    subject: `Your application for ${title} at Example Labs`,
    body: `Thank you for applying. We have received your application for ${title} at Example Labs. This is an automated message.`,
  });

  it("records the application from the mail and closes the row with the mail as evidence", () => {
    const key = gig();
    const id = parkedFilled(key, "bamboohr", 0);

    recordInboxMessages(MAILBOX, [receipt("m-1", "Widget Engineer a")], { db: t.db() });

    expect(listApplications({ db: t.db() }).map((a) => a.gigKey)).toEqual([key]);
    const item = getApplyItem(id, { db: t.db() })!;
    expect(item).toMatchObject({ state: "done", lastStatus: "submitted" });
    expect(item.lastNote).toContain("mail:m-1");
    expect(applyOverview({}, { db: t.db(), now: at(30) }).awaitingSend).toEqual([]);
  });

  it("closes a row still open behind an application recorded earlier, noting the mail", () => {
    const key = gig();
    const id = parkedFilled(key, "bamboohr", 0);
    record(key);
    t.db().prepare("UPDATE apply_queue SET state = 'parked', last_status = 'filled' WHERE id = ?").run(id);

    recordInboxMessages(MAILBOX, [receipt("m-2", "Widget Engineer a")], { db: t.db() });

    const item = getApplyItem(id, { db: t.db() })!;
    expect(item).toMatchObject({ state: "done", lastStatus: "submitted" });
    expect(item.lastNote).toContain("mail:m-2");
    expect(listApplyQueue({ state: "parked" }, { db: t.db() })).toEqual([]);
  });
});
