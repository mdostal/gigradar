// The duty-fit evals pass on the current engine (adjacent-role-fit, PANT-4309).
import { describe, expect, it } from "vitest";
import { runDutyFitEvals } from "./run.js";

describe("duty-fit evals", () => {
  it("has no wrong refusals and no wrong passes, in both directions and every engagement type", async () => {
    const report = await runDutyFitEvals();
    expect(report.results.filter(({ pass }) => !pass)).toEqual([]);
    expect(report.wrongRefusals).toBe(0);
    expect(report.wrongPasses).toBe(0);
    for (const e of ["eligible", "refuse", "read"]) expect(report.results.some((r) => r.expect === e)).toBe(true);
    for (const t of ["contract", "fractional", "full-time"]) expect(report.results.some((r) => r.engagement === t)).toBe(true);
    // The title-only tier it replaces gets some of these wrong, or the set proves nothing.
    expect(report.titleOnly.wrongRefusals + report.titleOnly.wrongPasses).toBeGreaterThan(0);
  });
});
