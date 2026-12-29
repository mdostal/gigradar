// The thin-listing evals pass on the current engine (PANT-3062).
import { describe, expect, it } from "vitest";
import { runThinListingEvals } from "./run.js";

describe("thin-listing evals", () => {
  it("falls back for listings with nothing to tailor to and still tailors a backed one", async () => {
    const { results, passed } = await runThinListingEvals();
    expect(results.filter(({ pass }) => !pass)).toEqual([]);
    expect(passed).toBe(results.length);
    expect(results.find(({ id }) => id === "no-description-teaching")?.reason).toBe("the listing has no description to tailor to");
  });
});
