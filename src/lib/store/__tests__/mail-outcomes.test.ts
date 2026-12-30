import { expect, it } from "vitest";
import { parseGmailMessage } from "../../inbox/gmail-sweep.js";
import { recordApplication } from "../applications.js";
import { ensureGig } from "../gigs.js";
import { listInboxOutcomes, recordInboxMessages } from "../inbox-followups.js";
import { listAssessmentRequests } from "../assessments.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("mail-outcomes");
const mailbox = "reader@example.test";
function apply(title: string, externalId = title, sourceId = "board") {
  const opts = { db: temp.db() };
  const { key } = ensureGig({ sourceId, externalId, title, company: "Winter Kite",
    url: `https://board.example/jobs/${externalId}` }, opts);
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null,
    confirmation: null, submittedAt: "2026-01-01T00:00:00.000Z" }, opts);
  return key;
}

function mail(sender: string, subject: string, body = "Your application was unsuccessful.", bulk = false) {
  return parseGmailMessage({
    id: "notice", threadId: "thread", internalDate: String(Date.parse("2026-02-01")),
    payload: { mimeType: "text/html", headers: [{ name: "From", value: sender }, { name: "Subject", value: subject },
      ...(bulk ? [{ name: "List-Unsubscribe", value: "<https://example.test/remove>" }] : [])],
      body: { data: Buffer.from(body).toString("base64url") } },
  })!;
}

it.each([
  mail("jobs@winterkite.test", "Update regarding Platform Engineer"),
  mail("no-reply@us.greenhouse-mail.io", "Winter Kite update", "Platform opening. Your application was unsuccessful."),
  mail("Winter Kite <no-reply@wellfound.com>", "Your Platform Engineer submission"),
  mail("jobs@linkedin.com", "Winter Kite • Platform Engineer"),
  mail("notify@gofractional.com", "Your introduction #ab123456"),
])("links one applied role and records rejection evidence once for $sender", (message) => {
  const db = temp.db();
  const key = apply("Platform Engineer", "platform-ab123456", "gofractional");
  apply("Product Engineer");
  recordInboxMessages(mailbox, [message, message], { db });
  expect(listInboxOutcomes({ db })).toMatchObject([{ gigKey: key, outcome: "rejection" }]);
  expect(db.prepare("SELECT stage FROM applications WHERE gig_key=?").get(key)).toMatchObject({ stage: "rejected" });
  expect(db.prepare("SELECT gig_key, learned_from FROM application_stage_history WHERE evidence='mail:notice'").all())
    .toEqual([{ gig_key: key, learned_from: "mail" }]);
});

it("keeps ties for review even if the other application closes before replay", () => {
  const db = temp.db();
  const keys = [apply("Platform Engineer"), apply("Product Engineer")];
  const message = mail("jobs@winterkite.test", "Engineer update");
  recordInboxMessages(mailbox, [message], { db });
  expect(db.prepare("SELECT DISTINCT stage FROM applications").all()).toEqual([{ stage: "applied" }]);
  db.prepare("UPDATE gigs SET status='archived' WHERE key=?").run(keys[0]!);
  recordInboxMessages(mailbox, [message], { db });
  expect(listInboxOutcomes({ db }, true)).toMatchObject([{ gigKey: null, candidateGigKeys: keys.sort() }]);
});

it.each([
  [mail("hello@food.test", "Food safety assessment: kitchen quiz", "Weekly tips"), false],
  [mail("no-reply@food.test", "Assessment invitation", "Please take the quiz.", true), false],
  [mail("no-reply@greenhouse.io", "Assessment invitation", "Please take the quiz.", true), true],
  [mail("jobs@winterkite.test", "Coding test", "Please complete the coding test."), true],
  [mail("invite@us.testgorilla.com", "Your quiz", "Ready"), true],
  [mail("jobs@winterkite.test", "Your quiz", '<a href="https://app.karat.com/session">Open</a>'), true],
])("checks assessment evidence for fixture %#", (message, expected) => {
  const db = temp.db();
  recordInboxMessages(mailbox, [message], { db });
  expect(listAssessmentRequests({ db })).toHaveLength(expected ? 1 : 0);
  expect(listInboxOutcomes({ db }).map(row => row.outcome)).toEqual(expected ? ["assessment"] : []);
});

it("ignores a no-reply broadcast even when it contains a matching role and deadline", () => {
  const db = temp.db();
  apply("Platform Engineer");
  recordInboxMessages(mailbox, [mail("Winter Kite <no-reply@winterkite.test>", "Platform Engineer at Winter Kite",
    "Please complete the assessment within 48 hours.", true)], { db });
  expect(db.prepare("SELECT * FROM inbox_followups").all()).toHaveLength(0);
  expect(db.prepare("SELECT stage FROM applications").get()).toMatchObject({ stage: "applied" });
});

it("does not accept a spoofed vendor suffix or a quoted employer", () => {
  const db = temp.db();
  apply("Platform Engineer");
  recordInboxMessages(mailbox, [
    mail("hello@codesignal.com.example", "Coding challenge", "Weekly recap"),
    { ...mail("jobs@linkedin.com", "Update", "Your application was unsuccessful.\n> Winter Kite"), id: "reply" },
  ], { db });
  expect(listInboxOutcomes({ db })).toMatchObject([{ outcome: "rejection", gigKey: null }]);
});

it("advances a known application during the sweep before the due list is read", () => {
  const db = temp.db();
  const key = apply("Platform Engineer");
  apply("Data Engineer");
  recordInboxMessages(mailbox, [mail("jobs@winterkite.test", "Your assessment for Platform Engineer",
    "Please complete the coding assessment.")], { db });
  expect(listInboxOutcomes({ db })).toMatchObject([{ gigKey: key, outcome: "assessment" }]);
  expect(db.prepare("SELECT gig_key FROM applications WHERE stage='assessment'").all()).toEqual([{ gig_key: key }]);
});
