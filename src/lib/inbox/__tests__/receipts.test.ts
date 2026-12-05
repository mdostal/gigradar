// The receipt classifier's boundary (#295). Every message here is invented.
import { describe, expect, it } from "vitest";
import type { InboxMessage } from "../classify.js";
import { classifyReceipt } from "../receipts.js";

const RECEIPT_BODY = "Thank you for applying to Example Labs. We have received your application for Senior Widget Engineer and our team will review it. This is an automated message.";

const message = (fields: Partial<InboxMessage> = {}): InboxMessage => ({
  id: "invented-message", threadId: "invented-thread", receivedAt: Date.UTC(2026, 10, 2),
  sender: "Example Labs Careers <no-reply@careers.example.test>",
  subject: "Your application for Senior Widget Engineer at Example Labs",
  body: RECEIPT_BODY, ...fields,
});

describe("classifyReceipt", () => {
  it.each([
    ["a plain automatic receipt", message()],
    ["a receipt from a careers address with no 'automated' wording", message({ sender: "careers@example.test", body: "Thanks for applying. We received your application and will be in touch if there is a match." })],
    ["a receipt whose only automatic mark is its text", message({ sender: "Example Labs <hello@example.test>", body: "We have received your application. Please do not reply to this email; this mailbox is not monitored." })],
    ["an ATS receipt", message({ sender: "no-reply@greenhouse.example.test", subject: "Application received", body: "Your application was received. Thank you for your interest in Example Labs." })],
  ])("files %s", (_name, mail) => {
    expect(classifyReceipt(mail)).toEqual({ receipt: true, doubts: [] });
  });

  it.each<[string, Partial<InboxMessage>, string]>([
    ["a rejection that thanks the applicant", { body: "Thank you for applying. Unfortunately we will not be moving forward with your application." }, "decision"],
    ["a rejection worded as 'position has been filled'", { body: "Thank you for applying. The position has been filled." }, "decision"],
    ["a 'not selected' notice", { body: "Thank you for applying. You were not selected for this role." }, "decision"],
    ["an interview invitation", { body: "Thank you for applying. We would like to invite you to interview next week." }, "next-stage"],
    ["a receipt that mentions a possible interview", { body: "We received your application. If selected, we will contact you to schedule an interview." }, "next-stage"],
    ["an assessment request", { body: "Thank you for applying. Please complete the coding test on our testing platform within 5 days." }, "next-stage"],
    ["a take-home notice", { body: "We received your application. A take-home exercise will follow." }, "next-stage"],
    ["a request to finish a profile", { body: "We received your application. Please complete your profile." }, "asks-for-something"],
    ["an incomplete application", { body: "Thank you for applying. Your application is incomplete." }, "asks-for-something"],
    ["an address to verify", { body: "Thank you for applying. Verify your email to continue." }, "asks-for-something"],
    ["a missing document", { body: "Thank you for applying. We still need your work permit." }, "asks-for-something"],
    ["a deadline", { body: "Thank you for applying. Applications close soon; the deadline is 12 November." }, "date-or-deadline"],
    ["a question", { body: "Thank you for applying. Are you able to relocate?" }, "question"],
    ["a reply in a thread", { subject: "Re: Your application for Senior Widget Engineer at Example Labs" }, "reply-in-a-thread"],
    ["a message that quotes an earlier one", { body: `${RECEIPT_BODY}\nOn Monday someone wrote:\n> Hello` }, "reply-in-a-thread"],
    ["a confirmation written by a person", { sender: "Invented Person <invented.person@example.test>", body: "Thanks for applying, I received your application and will read it this week." }, "not-automatic"],
    ["a sender with no readable address", { sender: "Example Labs Careers" }, "not-automatic"],
    ["a calendar invite", { calendar: "BEGIN:VCALENDAR\nEND:VCALENDAR" }, "calendar-invite"],
    ["mail that is not about an application", { subject: "Your weekly digest", body: "Ten new roles this week. This is an automated message." }, "not-a-confirmation"],
    ["a very long message", { body: `${RECEIPT_BODY} ${"More about the company. ".repeat(200)}` }, "too-long"],
    ["an offer", { body: "Thank you for applying. We are pleased to make you an offer." }, "decision"],
  ])("leaves %s in the inbox", (_name, fields, doubt) => {
    const verdict = classifyReceipt(message(fields));
    expect(verdict.receipt).toBe(false);
    expect(verdict.doubts).toContain(doubt);
  });

  it("never files mail the owner sent", () => {
    expect(classifyReceipt(message({ sent: true })).receipt).toBe(false);
  });

  it("treats a request hidden after the receipt wording as a request", () => {
    const body = `${RECEIPT_BODY} You must upload a cover letter before we can review it.`;
    expect(classifyReceipt(message({ body })).receipt).toBe(false);
  });
});
