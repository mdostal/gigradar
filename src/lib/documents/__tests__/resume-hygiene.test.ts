// Resume hygiene (PANT-2813): the text that must never reach a resume line.
import { describe, expect, it } from "vitest";
import { csvProseCells, isCasualAside, isResumeSafe, isSubstantiveBullet, resumeHygieneIssues, stripBlockquote } from "../resume-hygiene.js";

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
    ["> Choose your vault folder on first launch.", "markdown-artifact"],
    ["## Getting started", "markdown-artifact"],
    ["![build](https://ci.example.com/badge.svg) Builds on every push.", "markdown-artifact"],
    ["See [the docs](https://docs.example.com) for setup.", "markdown-artifact"],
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

describe("bullet quality (PANT-2816)", () => {
  it("strips README blockquote markers and nothing else", () => {
    expect(stripBlockquote("> Choose your vault folder on first launch.")).toBe("Choose your vault folder on first launch.");
    expect(stripBlockquote(">> Nested quote.")).toBe("Nested quote.");
    expect(stripBlockquote("Cut p99 latency from 900ms to 120ms > target.")).toBe("Cut p99 latency from 900ms to 120ms > target.");
  });

  it.each([
    "Did small consulting work for a few startups as well.",
    "Also helped with some hiring.",
    "Worked on kind of everything on the platform.",
    "Fixed bugs here and there.",
  ])("treats %s as a casual aside", (text) => {
    expect(isCasualAside(text)).toBe(true);
  });

  it.each([
    "Led the Kafka migration for the fleet telemetry platform.",
    "Designed the retrieval pipeline behind the support assistant.",
  ])("keeps %s as a statement of work", (text) => {
    expect(isCasualAside(text)).toBe(false);
    expect(isSubstantiveBullet(text)).toBe(true);
  });

  it("does not count a tool list or a fragment as an accomplishment", () => {
    expect(isSubstantiveBullet("Stack: TypeScript, Kafka, Postgres, Terraform")).toBe(false);
    expect(isSubstantiveBullet("Tools: Docker")).toBe(false);
    expect(isSubstantiveBullet("Shipped v2.")).toBe(false);
    expect(isSubstantiveBullet("Python, PyTorch, Kafka, TypeScript, Postgres")).toBe(false);
    expect(isSubstantiveBullet("Designed the ingest, the alerting service, and the on-call runbooks for the fleet.")).toBe(true);
  });
});
