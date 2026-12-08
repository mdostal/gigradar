import { describe, expect, it } from "vitest";

import { runCrossKnowledgeEvals } from "./run.js";

describe("cross-knowledge framing evals", () => {
  it("frames transferable experience, keeps the three kinds apart, and catches the false negatives", async () => {
    const report = await runCrossKnowledgeEvals();
    for (const result of report.results) {
      expect({ id: result.id, checks: result.checks }).toEqual({
        id: result.id, checks: Object.fromEntries(Object.keys(result.checks).map((key) => [key, true])),
      });
    }
    expect(report.passed).toBe(report.results.length);
    expect(report.results).toHaveLength(12);
  });
});
