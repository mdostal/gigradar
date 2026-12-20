import { describe, expect, it } from "vitest";
import { classifyInboxMessage, type InboxMessage } from "../classify.js";
import { extractAssessment } from "../../assessments/briefing.js";
import { classifyMailOutcome, isBulkMail, matchMailOutcome, matchMailOutcomeWithReason } from "../outcomes.js";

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

describe("receipts, newsletters and gig links (#556)", () => {
  it.each([
    "Thank you for applying. If your background is a match, we'd like to schedule an interview with you.",
    "We received your application. Shortlisted candidates will get an interview invitation within two weeks.",
    "Thanks for applying! We may reach out to schedule an interview.",
  ])("labels the receipt %s a confirmation, not an interview", (body) => {
    expect(classifyMailOutcome(message({ body }))).toBe("confirmation");
  });

  it("still reads an invitation sent with a receipt", () => {
    expect(classifyMailOutcome(message({ body: "Thank you for applying. We'd like to schedule an interview: please book a time." }))).toBe("interview");
  });

  it("never labels bulk mail an interview", () => {
    const invite = message({ sender: "Hiring Weekly <hello@hiringweekly.example>", body: "Please book an interview prep call with us." });
    expect(classifyMailOutcome(invite)).toBe("interview");
    expect(isBulkMail(invite)).toBe(false);
    expect(classifyMailOutcome({ ...invite, mailingList: true })).toBe("other");
    expect(classifyMailOutcome({ ...invite, sender: "Career Notes <careernotes@substack.com>" })).toBe("other");
    expect(classifyMailOutcome({ ...invite, sender: "Hiring Weekly <newsletter@hiringweekly.example>" })).toBe("other");
    // The store skips the assessment reader for bulk mail; without that this would be an assessment.
    expect(extractAssessment("Please complete the coding test within 5 days.", { relativeTo: 1 })).toBeDefined();
  });

  const gig = { company: "Example Robotics", title: "Staff Platform Engineer", url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001" };
  const other = { company: "Northwind", title: "Head of Data", url: "https://jobs.lever.co/northwind/1111", applyUrl: "https://northwind.example/apply/1111" };

  it("matches by a link to the listing or application first", () => {
    const mail = message({ sender: "no-reply@unknown.example", body: `Unfortunately we will not be moving forward.\nhttps://job-boards.greenhouse.io/examplerobotics/jobs/4000001?utm_source=mail` });
    expect(matchMailOutcomeWithReason(mail, [gig, other])).toEqual({ gig, match: "application-url" });
    expect(matchMailOutcomeWithReason(message({ body: "See https://northwind.example/apply/1111." }), [gig, other])).toEqual({ gig: other, match: "application-url" });
    expect(matchMailOutcomeWithReason(message({ body: "> https://northwind.example/apply/1111" }), [gig, other])).toBeUndefined();
  });

  it("then by company and role, from the employer's domain or an ATS", () => {
    const subject = "Your Head of Data application at Northwind";
    expect(matchMailOutcomeWithReason(message({ subject, sender: "talent@northwind-careers.example" }), [gig, other])).toEqual({ gig: other, match: "company-role" });
    expect(matchMailOutcomeWithReason(message({ subject, sender: "no-reply@hire.lever.co" }), [gig, other])).toEqual({ gig: other, match: "company-role" });
    expect(matchMailOutcomeWithReason(message({ subject, sender: "no-reply@us.greenhouse-mail.io" }), [gig, other])).toEqual({ gig: other, match: "company-role" });
    expect(matchMailOutcomeWithReason(message({ subject, sender: "jobs@stranger.example" }), [gig, other])).toBeUndefined();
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
