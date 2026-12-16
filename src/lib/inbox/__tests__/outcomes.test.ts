import { describe, expect, it } from "vitest";
import { classifyInboxMessage, type InboxMessage } from "../classify.js";
import { classifyMailOutcome, matchMailOutcome } from "../outcomes.js";

const message = (fields: Partial<InboxMessage>): InboxMessage => ({
  id: "invented-message", threadId: "invented-thread", receivedAt: 1,
  sender: "Hiring <jobs@careers.example.test>", subject: "", body: "", ...fields,
});

describe("mail outcomes", () => {
  it.each([
    ["We received your application.", "confirmation"],
    ["We received your application. Please complete your profile.", "confirmation"],
    ["> Your application was unsuccessful.", "other"],
    ["We received your application. If selected, we will contact you to schedule an interview.", "confirmation"],
    ["Your application was unsuccessful. Thank you for applying.", "rejection"],
    ["Please book an interview.", "interview"],
    ["Could you share your availability for an interview?", "interview"],
    ["Please complete your application.", "other"],
    ["Thanks for your note.\n> Please book an interview.", "other"],
  ])("classifies %s as %s", (body, outcome) => {
    expect(classifyMailOutcome(message({ body }))).toBe(outcome);
  });

  const gig = { company: "Example Labs, Inc.", title: "Senior C++ Engineer (Remote)", url: "https://example.test/jobs/1" };

  it("uses the dedupe identity and sender domain together", () => {
    const mail = message({ subject: "Re: Your Sr. C++ Engineer application at Example Labs" });
    expect(matchMailOutcome(mail, [gig])).toBe(gig);
    expect(matchMailOutcome({ ...mail, sender: "jobs@example.test.attacker.test" }, [gig])).toBeUndefined();
    expect(matchMailOutcome({ ...mail, sender: "jobs@other.test" }, [gig])).toBeUndefined();
    expect(matchMailOutcome(mail, [{ ...gig, title: "Senior C# Engineer" }])).toBeUndefined();
    expect(matchMailOutcome(mail, [{ ...gig, title: "C++ Engineer" }])).toBeUndefined();
    expect(matchMailOutcome(mail, [{ ...gig, company: "Example Labs GmbH" }])).toBeDefined();
    expect(matchMailOutcome({ ...mail, subject: `${mail.subject} GmbH` }, [gig])).toBeUndefined();
  });

  it("leaves ambiguous matches and quoted identities for review", () => {
    const mail = message({ subject: "Application for Senior C++ Engineer at Example Labs" });
    expect(matchMailOutcome(mail, [gig, { ...gig, url: "https://example.test/jobs/2" }])).toBeUndefined();
    expect(matchMailOutcome(message({ body: `Thanks.\n> ${mail.subject}` }), [gig])).toBeUndefined();
    expect(matchMailOutcome(message({ body: `We received your application for Senior C++ Engineer at Example Labs.` }), [gig])).toBe(gig);
  });
});

describe("board closures", () => {
  it.each([
    ["Update on Engineer at Example", "Unfortunately, this role is no longer available.", "client-pulled"],
    ["Update on your application: Example", "The company changed the scope of this mission, and the Engineer role you applied for has been removed.", "scope-removed"],
    ["Engineer at Example", "We have closed the position and will not move forward.", "client-pulled"],
    ["Engineer at Example", "Archived due to lack of activity", "archived-inactive"],
    ["Intro Request Update - Engineer @ Example", "The position has been filled.", "filled"],
  ])("%s / %s", (subject, body, reason) => {
    const mail = message({ subject, body });
    const gig = { title: "Engineer", company: "Example", url: "https://example.test/job" };
    expect(classifyMailOutcome(mail)).toBe("closed");
    expect(classifyInboxMessage(mail)).toMatchObject({ kind: "closed", reason });
    expect(matchMailOutcome(mail, [gig])).toBe(gig);
  });

  it("ignores quoted closure language", () => {
    expect(classifyMailOutcome(message({ body: "Your application was unsuccessful.\n> The position has been filled." }))).toBe("rejection");
  });
});
