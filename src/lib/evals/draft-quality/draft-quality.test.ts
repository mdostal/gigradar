import { expect, it, vi } from "vitest";
import type { DraftContent } from "../../types.js";
import { fixtures } from "./fixtures.js";
import { runDraftEvals, scoreDraft } from "./run.js";

it("scores both fixed prompts deterministically through the real generator without network", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline eval attempted network access"));
  try {
    const report = await runDraftEvals();
    expect(await runDraftEvals()).toEqual(report);
    expect(report.results.map(({ id }) => id)).toEqual(["lake-survey", "archive-catalog"]);
    expect(report.passed).toBe(2);
    for (const result of report.results) {
      expect(result.checks).toEqual({ grounded: true, voice: true, reuse: true, closing: true });
      expect(result.adaptedDistance).toBeLessThan(result.baselineDistance!);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it("rejects invented claims, missing citations, a voice tie, and reuse at the threshold", () => {
  const fixture = fixtures[0]!;
  const [voice, evidence] = fixture.library;
  const [question, answer] = Object.entries(fixture.adapted.answers)[0]!;
  const draft: DraftContent = {
    ...fixture.adapted,
    format: fixture.format,
    grounding: {
      evidenceIds: [evidence!.id],
      voiceIds: [voice!.id],
      citations: [{ question, sentence: answer, ids: [evidence!.id] }],
      warnings: [],
    },
  };
  expect(scoreDraft(fixture, draft, fixture.baseline).pass).toBe(true);
  const generic = scoreDraft(fixture, { ...draft, coverText: "Thanks for reading. Happy to talk." }, fixture.baseline);
  expect(generic.checks.closing).toBe(false);
  expect(generic.pass).toBe(false);
  const invented = { ...draft, answers: { [question]: "I mapped thirty coves." } };
  expect(scoreDraft(fixture, invented, fixture.baseline).checks.grounded).toBe(false);
  expect(scoreDraft(fixture, { ...draft, grounding: undefined }, fixture.baseline).checks.grounded).toBe(false);
  expect(scoreDraft(fixture, draft, draft).checks.voice).toBe(false);
  const copied = { ...draft, answers: { [question]: "Check the chart. Read." } };
  expect(scoreDraft(fixture, copied, fixture.baseline).checks.reuse).toBe(false);
  const short = { ...draft, answers: { [question]: "Check the chart." } };
  expect(scoreDraft(fixture, short, fixture.baseline).checks.reuse).toBe(true);
});
