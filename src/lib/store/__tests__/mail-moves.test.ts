// The move log and which mail may be filed (#295). Every message here is invented.
import { expect, it } from "vitest";
import { recordApplication } from "../applications.js";
import { ensureGig } from "../gigs.js";
import { recordInboxMessages } from "../inbox-followups.js";
import {
  getMailMove, listMailMoves, listReceiptCandidates, markMailMoveUndone, MAX_MOVE_ATTEMPTS, recordMailMove, wasMovedBefore,
} from "../mail-moves.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("mail-moves");
const MAILBOX = "owner@example.test";

function seedApplication(id: string): string {
  const { key } = ensureGig({
    sourceId: "board", externalId: id, title: `Widget Engineer ${id}`, company: "Example Labs", url: `https://example.test/jobs/${id}`,
  }, { db: temp.db() });
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-01T00:00:00.000Z" }, { db: temp.db() });
  return key;
}

const mail = (id: string, body: string, fields: { subject?: string; sender?: string } = {}) => ({
  id, threadId: `thread-${id}`, receivedAt: Date.parse("2026-11-02T00:00:00Z") + id.length,
  sender: fields.sender ?? "Example Labs Careers <no-reply@example.test>",
  subject: fields.subject ?? "Your application for Widget Engineer a at Example Labs", body,
});

const RECEIPT = "Thank you for applying. We have received your application for Widget Engineer a at Example Labs. This is an automated message.";

it("offers only receipts that belong to an application", () => {
  const gigKey = seedApplication("a");
  const db = temp.db();
  recordInboxMessages(MAILBOX, [
    mail("receipt", RECEIPT),
    mail("rejection", "Thank you for applying for Widget Engineer a at Example Labs. Unfortunately we will not be moving forward."),
    mail("interview", "Thank you for applying for Widget Engineer a at Example Labs. We would like to invite you to interview."),
    mail("assessment", "Thank you for applying for Widget Engineer a at Example Labs. Please complete the coding test within 5 days."),
    mail("request", "We received your application for Widget Engineer a at Example Labs. Please complete your profile."),
    mail("unmatched", "Thank you for applying. We have received your application. This is an automated message.", { subject: "Your application to Other Company", sender: "no-reply@other.test" }),
  ], { db });

  const rows = db.prepare("SELECT message_id, receipt, gig_key FROM inbox_followups ORDER BY message_id").all() as { message_id: string; receipt: number; gig_key: string | null }[];
  expect(Object.fromEntries(rows.map((r) => [r.message_id, r.receipt]))).toMatchObject({ receipt: 1, rejection: 0, interview: 0, assessment: 0, request: 0 });
  expect(listReceiptCandidates(MAILBOX, { db })).toEqual([
    { mailbox: MAILBOX, messageId: "receipt", threadId: "thread-receipt", gigKey, receivedAt: expect.any(Number) },
  ]);
  expect(listReceiptCandidates("someone-else@example.test", { db })).toEqual([]);
});

it("never offers mail read before filing existed", () => {
  seedApplication("a");
  const db = temp.db();
  recordInboxMessages(MAILBOX, [mail("old", RECEIPT)], { db });
  db.prepare("UPDATE inbox_followups SET receipt = NULL").run();
  expect(listReceiptCandidates(MAILBOX, { db })).toEqual([]);
});

it("moves a message once, retries a failure a few times, and never re-files one that was put back", () => {
  seedApplication("a");
  const db = temp.db();
  recordInboxMessages(MAILBOX, [mail("receipt", RECEIPT)], { db });
  const [candidate] = listReceiptCandidates(MAILBOX, { db });
  const base = { sourceId: "mail", candidate: candidate!, label: "Receipts" };

  recordMailMove({ ...base, state: "would-move" }, { db });
  expect(listReceiptCandidates(MAILBOX, { db })).toHaveLength(1);

  // A mailbox-wide failure does not use up the message's attempts.
  recordMailMove({ ...base, state: "failed", detail: "no permission" }, { db });
  expect(listMailMoves({ db })[0]).toMatchObject({ state: "failed", attempts: 0, detail: "no permission" });
  for (let i = 0; i < MAX_MOVE_ATTEMPTS - 1; i++) recordMailMove({ ...base, state: "failed", detail: "refused", countAttempt: true }, { db });
  expect(listReceiptCandidates(MAILBOX, { db })).toHaveLength(1);

  recordMailMove({ ...base, state: "moved", locator: "<invented@example.test>", at: "2026-11-03T00:00:00.000Z" }, { db });
  const [move] = listMailMoves({ db });
  expect(move).toMatchObject({
    state: "moved", messageId: "receipt", label: "Receipts", locator: "<invented@example.test>", detail: null,
    movedAt: "2026-11-03T00:00:00.000Z", title: "Widget Engineer a", company: "Example Labs",
  });
  expect(listReceiptCandidates(MAILBOX, { db })).toEqual([]);
  expect(wasMovedBefore(MAILBOX, "<invented@example.test>", { db })).toBe(true);
  expect(wasMovedBefore(MAILBOX, "<other@example.test>", { db })).toBe(false);

  expect(markMailMoveUndone(move!.id, { db, at: "2026-11-04T00:00:00.000Z" })).toBe(true);
  expect(markMailMoveUndone(move!.id, { db })).toBe(false);
  expect(getMailMove(move!.id, { db })).toMatchObject({ state: "undone", undoneAt: "2026-11-04T00:00:00.000Z" });
  // Nothing brings an undone row back to "moved".
  recordMailMove({ ...base, state: "moved" }, { db });
  expect(getMailMove(move!.id, { db })!.state).toBe("undone");
  expect(listReceiptCandidates(MAILBOX, { db })).toEqual([]);
});

it("gives up on a message that keeps failing", () => {
  seedApplication("a");
  const db = temp.db();
  recordInboxMessages(MAILBOX, [mail("receipt", RECEIPT)], { db });
  const [candidate] = listReceiptCandidates(MAILBOX, { db });
  for (let i = 0; i < MAX_MOVE_ATTEMPTS; i++) recordMailMove({ sourceId: "mail", candidate: candidate!, label: "Receipts", state: "failed", countAttempt: true }, { db });
  expect(listReceiptCandidates(MAILBOX, { db })).toEqual([]);
});
