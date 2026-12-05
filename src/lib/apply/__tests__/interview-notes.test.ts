import { describe, expect, it } from "vitest";
import { interviewNotes } from "../interview-notes.js";
import type { ContentItem } from "../../content/schema.js";

const item = (text: string, overrides: Partial<ContentItem> = {}): ContentItem => ({
  text, id: text, title: "Platform migration", kind: "note", source: "library", date: "2026-01-01",
  hash: "", useFor: "evidence", tags: [], enabled: true, neverQuote: false, ...overrides,
});

describe("interview notes", () => {
  it("uses verbatim metrics and confirmed answers and suppresses private rates", () => {
    const notes = interviewNotes({
      gig: { title: "Platform lead", rate: { min: 180, max: 210, unit: "hour" } },
      type: "recruiter",
      prep: { predictedQuestions: ["What is your salary floor?", "When could you start?", "Can you do 141?"] },
      answers: [
        { id: "start", question: "When could you start", answer: "In two weeks." },
        { id: "interest", question: "What interests you about this role?", answer: "141" },
      ],
      profile: { roles: ["Architect"], skills: ["TypeScript"] },
      content: [
        item("My minimum is $141."),
        item("Moved 12 services to the new platform."),
        item("Reduced downtime by 30%.", { neverQuote: true }),
        item("Maintained 8 test clusters."),
      ],
      terms: { hourlyFloor: 141, annualFloor: 124000, availableWeeklyHours: 15, hourlyAsk: 200 },
    });
    expect(notes.stories).toEqual(["Moved 12 services to the new platform.", "Maintained 8 test clusters."]);
    expect(notes.questions).toEqual([
      { question: "When could you start?", answer: "In two weeks." },
      { question: "Tell me about yourself", answer: "Architect · TypeScript" },
      { question: "What interests you about this role?", answer: null },
    ]);
    expect(notes.postedPay).toBe("$180–$210 per hour");
    expect(notes.quote).toBe("USD 200 per hour");
    expect(JSON.stringify(notes)).not.toContain("141");
  });

  it("keeps quantified business evidence and suppresses configured floors in library text", () => {
    const notes = interviewNotes({
      gig: { title: "Engineering lead" },
      type: "hiring-manager",
      prep: null,
      content: [
        item("My minimum acceptable figure is $124k."),
        item("My minimum contract rate is 141."),
        item("Cut cloud spend by $1.2M a year across 3 regions."),
        item("Grew annual recurring revenue 40% in 18 months."),
        item("Reduced the error rate from 5% to 0.5%."),
      ],
      answers: [],
      terms: { hourlyFloor: 141, annualFloor: 124000, availableWeeklyHours: 15, hourlyAsk: 200 },
    });

    expect(notes.stories).toEqual([
      "Cut cloud spend by $1.2M a year across 3 regions.",
      "Grew annual recurring revenue 40% in 18 months.",
      "Reduced the error rate from 5% to 0.5%.",
    ]);
  });

  it("keeps confirmed answers ahead of blanks and matches across trailing punctuation", () => {
    const notes = interviewNotes({
      gig: { title: "Engineering lead" },
      type: "recruiter",
      prep: { likelyQuestions: [
        "What interests you about this role?",
        "Tell me about a migration you led.",
        "Which tools do you use?",
        "When could you start?",
      ] },
      content: [],
      answers: [
        { id: "migration", question: "Tell me about a migration you led", answer: "I migrated 12 services." },
        { id: "start", question: "When could you start!", answer: "In two weeks." },
      ],
    });

    expect(notes.questions).toEqual([
      { question: "Tell me about a migration you led.", answer: "I migrated 12 services." },
      { question: "When could you start?", answer: "In two weeks." },
      { question: "What interests you about this role?", answer: null },
    ]);
  });

  it("keeps missing inputs blank and does not quote an ask that coincides with a floor", () => {
    const notes = interviewNotes({
      gig: { title: "Engineer", employmentType: "full-time" },
      type: "offer",
      prep: null,
      content: [],
      answers: [],
      terms: { hourlyFloor: 100, annualFloor: 200000, annualAsk: 200000, hourlyAsk: 120, availableWeeklyHours: 40 },
    });
    expect(notes).toMatchObject({ stories: [], postedPay: null, quote: null });
    expect(notes.questions.every(({ answer }) => answer === null)).toBe(true);
    expect(notes.tip).toContain("repayment terms");
  });
});
