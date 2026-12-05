import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("the tracker panel merges candidate gigs and can undo the merge", async ({ page }) => {
  const { closeDb, ensureGig } = await import("../../src/lib/store");
  const { recordTrackerRun } = await import("../../src/lib/store/tracker-runs");
  const title = "Tracker Fixture Engineer";
  const company = "Illustration Labs";
  const keys = ["fictional-board", "fictional-mirror"].map((sourceId) => ensureGig({
    sourceId, externalId: "test-role", title, company, url: `https://${sourceId}.example.test/test-role`,
  }).key);
  recordTrackerRun({
    trackerId: "wellfound",
    outcome: "ok",
    summary: { rows: 1, moved: 0, found: 0, current: 0, unmatched: 1, unknownLabels: 0, ambiguous: [keys] },
  });
  closeDb();

  await page.goto("/");
  const tracker = page.getByRole("region", { name: "Board status sync" });
  await expect(tracker.getByText(`Ambiguous row fits ${keys.join(", ")}`)).toBeVisible();
  await tracker.getByRole("button", { name: "Merge gigs", exact: true }).click();
  await expect(tracker.getByText(`${keys[1]} merged into ${keys[0]}`)).toBeVisible();
  await expect(tracker.getByRole("button", { name: "Merge gigs", exact: true })).toHaveCount(0);

  await tracker.getByRole("button", { name: "Undo merge" }).click();
  await expect(tracker.getByRole("button", { name: "Undo merge" })).toHaveCount(0);
  await expect(tracker.getByRole("button", { name: "Merge gigs", exact: true })).toBeVisible();
});
