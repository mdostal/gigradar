import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("metrics shows recorded movement, a small sample, and local feedback reasons", async ({ page }) => {
  const { closeDb, importApplications, setOutcome } = await import("../../src/lib/store");
  const [application] = importApplications([{
    url: "https://jobs.lever.co/example/analytics-fixture",
    title: "Senior Analytics Engineer",
    channel: "manual",
    resumeUsed: "analytics.pdf",
    submittedAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
    stage: "interview",
  }]);
  if (!application) throw new Error("Failed to seed analytics application");
  setOutcome(application.gigKey, "rejected", "The salary was above our budget.");
  closeDb();

  await page.goto("/metrics");
  await expect(page.getByRole("heading", { name: "Weekly summary" })).toBeVisible();
  await expect(page.getByText("Compensation (1)", { exact: true })).toBeVisible();
  const analytics = page.getByRole("region", { name: "Application performance" });
  await analytics.getByLabel("Group applications by").selectOption("ats");
  const row = analytics.getByRole("row", { name: /lever/ });
  await expect(row.getByText("Small sample")).toBeVisible();
  await expect(row.getByRole("cell").nth(5)).toHaveText("1");
  await analytics.getByLabel("Group applications by").selectOption("resume");
  await expect(analytics.getByRole("rowheader", { name: "analytics.pdf" })).toBeVisible();
});
