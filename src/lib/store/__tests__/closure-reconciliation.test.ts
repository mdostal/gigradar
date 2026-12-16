import { expect, it } from "vitest";
import { gofractionalTracker } from "../../trackers/gofractional.js";
import { reconcileTrackerRows } from "../../trackers/reconcile.js";
import { listApplicationLedger, listStageHistory } from "../applications.js";
import { ensureGig, getGig, setOutcome } from "../gigs.js";
import { linkedInboxMessageIds, recordInboxMessages } from "../inbox-followups.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("closure-reconciliation");
const mailbox = "owner@example.test";
const row = { title: "Engineer", company: "Example", stageLabel: "Not selected", jobId: "123", jobUrl: "https://example.test/job/123" };
const mail = {
  id: "pull", threadId: "thread", receivedAt: Date.parse("2026-11-03T00:00:00Z"),
  sender: "jobs@example.test", subject: "Update on Engineer at Example", body: "Unfortunately, this role is no longer available.",
};

it("corrects a cached portal rejection once and preserves the original stage event", () => {
  const opts = { db: temp.db() };
  const sync = () => reconcileTrackerRows(gofractionalTracker, [row], opts);
  const key = sync().found[0]!.gigKey;
  expect(getGig(key, opts)).toMatchObject({ outcomeSource: "tracker", outcomeReason: "rejected" });
  recordInboxMessages(mailbox, [{ ...mail, body: "Status update." }], opts, "gmail");
  opts.db.exec("UPDATE inbox_followups SET closure_checked = 0");
  expect(linkedInboxMessageIds(mailbox, opts).has(mail.id)).toBe(false);
  recordInboxMessages(mailbox, [mail], opts, "gmail");
  recordInboxMessages(mailbox, [mail], opts, "gmail");
  expect(linkedInboxMessageIds(mailbox, opts).has(mail.id)).toBe(true);
  expect(sync().moved).toEqual([]);
  expect(getGig(key, opts)).toMatchObject({ outcomeSource: "email", outcomeReason: "client-pulled", status: "archived" });
  expect(listStageHistory({}, opts).filter(h => h.toStage === "expired")).toMatchObject([
    { fromStage: "rejected", learnedFrom: "mail", evidence: "mail:pull" },
  ]);
});

it("keeps email-first and manual closures through later board syncs", () => {
  const opts = { db: temp.db() };
  const { key } = ensureGig({ ...row, sourceId: "gofractional", externalId: row.jobId, url: row.jobUrl }, opts);
  recordInboxMessages(mailbox, [mail], opts);
  expect(reconcileTrackerRows(gofractionalTracker, [row], opts).moved).toEqual([]);
  expect(listApplicationLedger(opts)[0]?.stage).toBe("expired");
  setOutcome(key, "scope-removed", null, opts);
  expect(reconcileTrackerRows(gofractionalTracker, [row], opts).moved).toEqual([]);
  expect(getGig(key, opts)).toMatchObject({ outcomeSource: "manual", outcomeReason: "scope-removed" });
});

it("respects a separate explicit rejection even when the portal got there first", () => {
  const opts = { db: temp.db() };
  const key = reconcileTrackerRows(gofractionalTracker, [row], opts).found[0]!.gigKey;
  recordInboxMessages(mailbox, [{ ...mail, id: "decline", receivedAt: mail.receivedAt - 1, body: "Your application was unsuccessful." }, mail], opts);
  expect(getGig(key, opts)).toMatchObject({ outcomeReason: "rejected", outcomeSource: "email" });
});
