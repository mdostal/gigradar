// Resume hygiene (PANT-2813): the text that must never reach a resume line.
import { describe, expect, it } from "vitest";
import { csvProseCells, isResumeSafe, resumeHygieneIssues } from "../resume-hygiene.js";

const codes = (text: string) => resumeHygieneIssues(text).map(({ code }) => code);

describe("resumeHygieneIssues", () => {
  it.each([
    ['Stack: Swift, Core ML, ...","Austin, TX",Jan 2025,Apr 2026', "csv-artifact"],
    ['EY,Manager Technology Consulting - Solution Architect,"Zilker Technology was acquired by EY in 2020.', "csv-artifact"],
    ["Has the owner shipped a Swift app?", "question"],
    ["Owner-confirmed: led the Kafka migration.", "owner-note"],
    ["The owner has not worked at a bank.", "negative-disclaimer"],
    ["No to all of the above.", "negative-disclaimer"],
    ["Built services in Java, React, and .", "broken-sentence"],
  ])("flags %s", (text, code) => {
    expect(codes(text)).toContain(code);
  });

  it.each([
    "Sr. Architect · Feb 2015 – Nov 2020",
    "Built .NET and Node.js services for U.S. clients.",
    "Live: https://example.com/app?ref=resume",
    "Kafka 3.6, TypeScript",
  ])("passes %s", (text) => {
    expect(isResumeSafe(text)).toBe(true);
  });
});

describe("csvProseCells", () => {
  it("keeps the prose cells of a raw export row and drops places and dates", () => {
    expect(csvProseCells('EY,Solution Architect,"Zilker Technology was acquired by EY in 2020.","Austin, TX",Jan 2025,Apr 2026'))
      .toEqual(["Zilker Technology was acquired by EY in 2020."]);
  });

  it("leaves prose as it is", () => {
    expect(csvProseCells("Led the Kafka migration, end to end.")).toEqual(["Led the Kafka migration, end to end."]);
  });
});
