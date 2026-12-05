import { describe, expect, it } from "vitest";

import { missingAccountOffers } from "../offers.js";

// Invented accounts only.
describe("missingAccountOffers", () => {
  const sources = [
    { id: "wellfound", enabled: true },
    { id: "linkedin", enabled: true },
    { id: "linkedin-feed", enabled: true },
    { id: "braintrust", enabled: false },
    { id: "my-board", enabled: true },
  ];
  const trackers = new Map([["wellfound", "wellfound"], ["linkedin", "linkedin-feed"], ["braintrust", "braintrust"]]);

  it("offers one account per platform an enabled source or active tracker reads", () => {
    const offers = missingAccountOffers([], sources, trackers);
    expect(offers.map((o) => o.platform)).toEqual(["wellfound", "linkedin", "my-board"]);
    expect(offers.find((o) => o.platform === "linkedin")).toMatchObject({
      label: "LinkedIn",
      sourceIds: ["linkedin", "linkedin-feed"],
      trackerIds: ["linkedin"],
      suggested: { id: "linkedin", platform: "linkedin", label: "LinkedIn" },
    });
  });

  it("offers nothing for a platform an account already covers", () => {
    const offers = missingAccountOffers(
      [{ id: "wf-test", platform: "wellfound" }, { id: "board", platform: "custom", sourceIds: ["my-board"] }],
      sources,
      trackers,
    );
    expect(offers.map((o) => o.platform)).toEqual(["linkedin"]);
  });

  it("suggests an id that is not taken", () => {
    const offers = missingAccountOffers([{ id: "linkedin", platform: "elsewhere", sourceIds: [] }], [{ id: "linkedin", enabled: true }], new Map());
    expect(offers[0]?.suggested.id).toBe("linkedin-2");
  });

  it("ignores disabled sources and trackers whose source is disabled", () => {
    expect(missingAccountOffers([], [{ id: "braintrust", enabled: false }], new Map([["braintrust", "braintrust"]]))).toEqual([]);
  });
});
