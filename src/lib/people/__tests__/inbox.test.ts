// People memory from the inbox sweep (#301). Senders, companies and
// message text are invented.
import { describe, expect, it } from "vitest";
import type { InboxMessage } from "../../inbox/classify.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { companyRollup, getCompany, listInteractions, listPeople, recordApplication, recordScan } from "../../store/index.js";
import { isAutomatedSender, parseSender, recordInboxInteractions } from "../inbox.js";

const temp = useTempDb("people-inbox");
const MAILBOX = "owner@mailbox.example";

function seed(): string {
  const db = temp.db();
  recordScan(
    [{ sourceId: "board", gigs: [{ sourceId: "board", externalId: "1", title: "Staff Platform Engineer", company: "Northwind Robotics", url: "https://jobs.example.test/1" }] }],
    { db, now: at(0) },
  );
  recordApplication({ gigKey: "board:1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(0) }, { db });
  return "board:1";
}

function message(id: string, minutes: number, sender: string, subject: string, body: string, threadId = `t-${id}`): InboxMessage {
  return { id, threadId, receivedAt: Date.parse(at(minutes)), sender, subject, body };
}

function sweep(messages: InboxMessage[]): number {
  const db = temp.db();
  recordInboxMessages(MAILBOX, messages, { db }, "gmail");
  return recordInboxInteractions(MAILBOX, messages, { db, config: null });
}

describe("parseSender", () => {
  it("splits a From header and spots automated senders", () => {
    expect(parseSender('"Priya Raman" <Priya@Harbor.example>')).toEqual({ name: "Priya Raman", email: "priya@harbor.example" });
    expect(parseSender("priya@harbor.example")).toEqual({ name: null, email: "priya@harbor.example" });
    expect(parseSender("Careers Team")).toEqual({ name: "Careers Team", email: null });
    expect(isAutomatedSender("no-reply@northwind.example")).toBe(true);
    expect(isAutomatedSender("notifications@northwind.example")).toBe(true);
    expect(isAutomatedSender("priya@harbor.example")).toBe(false);
  });
});

describe("recordInboxInteractions", () => {
  it("attaches a request from a person to the sender, the application and its company", () => {
    const gigKey = seed();
    const db = temp.db();
    const written = sweep([
      message("m1", 60, '"Priya Raman" <priya@harbor.example>', "Staff Platform Engineer at Northwind Robotics", "Hi, could you share your availability for a call about the Staff Platform Engineer role at Northwind Robotics?"),
    ]);
    expect(written).toBe(1);

    const [person] = listPeople({}, { db });
    expect(person).toMatchObject({ name: "Priya Raman", company: null, handles: [{ channel: "email", handle: "priya@harbor.example" }], applications: [{ gigKey, relation: "contact" }], firstContact: at(60), lastContact: at(60) });
    const company = getCompany({ name: "Northwind Robotics" }, { db })!;
    expect(listInteractions({ personIds: [person!.id] }, { db })).toMatchObject([
      { companyId: company.id, gigKey, kind: "inbound-message", outcome: "replied", occurredAt: at(60), source: "mail", externalRef: `mail:${MAILBOX}:m1` },
    ]);
    expect(listInteractions({ personIds: [person!.id] }, { db })[0]!.summary).toContain("Staff Platform Engineer at Northwind Robotics");
    expect(companyRollup(company.id, { db })).toMatchObject({ sent: 1, replied: 1, rejected: 0, lastOutcome: { outcome: "replied", at: at(60) } });
  });

  it("attaches an automated rejection to the company only, with a fixed label and no body text", () => {
    const gigKey = seed();
    const db = temp.db();
    sweep([
      message("m2", 90, "Northwind Robotics Careers <no-reply@jobs.example.test>", "Application update: Staff Platform Engineer at Northwind Robotics", "Thank you for your interest in the Staff Platform Engineer role at Northwind Robotics. Unfortunately, we have decided to move forward with other candidates. SECRET-BODY-MARKER"),
    ]);

    expect(listPeople({}, { db })).toEqual([]);
    const company = getCompany({ name: "Northwind Robotics" }, { db })!;
    const interactions = listInteractions({ gigKeys: [gigKey] }, { db });
    expect(interactions).toMatchObject([{ personId: null, companyId: company.id, kind: "inbound-message", outcome: "rejected", summary: "Rejection received by mail" }]);
    expect(JSON.stringify(interactions)).not.toContain("SECRET-BODY-MARKER");
    expect(companyRollup(company.id, { db })).toMatchObject({ sent: 1, replied: 1, rejected: 1, lastOutcome: { outcome: "rejected", at: at(90) } });
  });

  it("records each message once however often the sweep sees it", () => {
    seed();
    const db = temp.db();
    const messages = [message("m1", 60, '"Priya Raman" <priya@harbor.example>', "Staff Platform Engineer at Northwind Robotics", "Could you share your availability for the Staff Platform Engineer role at Northwind Robotics?")];
    expect(sweep(messages)).toBe(1);
    expect(sweep(messages)).toBe(0);
    expect(listInteractions({}, { db })).toHaveLength(1);
    expect(listPeople({}, { db })).toHaveLength(1);
  });

  it("ignores mail that is neither tied to an application nor a request", () => {
    seed();
    const db = temp.db();
    expect(sweep([message("m3", 10, "Deals <offers@shop.example>", "Weekend sale", "Everything must go this weekend.")])).toBe(0);
    expect(listInteractions({}, { db })).toEqual([]);
    expect(listPeople({}, { db })).toEqual([]);
    expect(recordInboxInteractions(MAILBOX, [], { db, config: null })).toBe(0);
  });
});
