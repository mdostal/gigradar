import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("metrics shows recorded movement, a small sample, and local feedback reasons", async ({ page }) => {
  const { closeDb, importApplications, setOutcome } = await import("../../src/lib/store");
  const [application] = importApplications([{
    url: "https://jobs.lever.co/example/analytics-fixture",
    title: "Senior Analytics Engineer",
    channel: "manual",
    resumeUsed: "analytics.pdf",
    coverLetterUsed: "analytics-letter-v1",
    answerSetUsed: "engineering-v2",
    stageAt: new Date(Date.now() - 12 * 60 * 60_000).toISOString(),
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
  const row = analytics.getByRole("row", { name: /Lever/ });
  await expect(row.getByText("Small sample")).toBeVisible();
  await expect(row.getByText("100% (1/1)", { exact: true })).toHaveCount(3);
  await expect(row.getByText("12.0 h (n=1)", { exact: true })).toBeVisible();
  await analytics.getByLabel("Group applications by").selectOption("resume");
  await expect(analytics.getByRole("rowheader", { name: "analytics.pdf" })).toBeVisible();
  await analytics.getByLabel("Group applications by").selectOption("coverLetter");
  await expect(analytics.getByRole("rowheader", { name: "With cover letter" })).toBeVisible();
  await analytics.getByLabel("Group applications by").selectOption("answerSet");
  await expect(analytics.getByRole("rowheader", { name: "engineering-v2" })).toBeVisible();
});

test("positioning ranks replies and recurring questions with the applications behind them", async ({ page }) => {
  const { closeDb, dismissNeedsAnswer, importApplications, raiseNeedsAnswer, resolveNeedsAnswer, setApplicationStage } = await import("../../src/lib/store");
  const submittedAt = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const titles = ["Chief Technology Officer", "Senior Engineer", "Solutions Architect", "Product Manager"];
  const applications = importApplications(titles.map((title, index) => ({
    url: `https://example.com/positioning/${index}`,
    title,
    channel: "manual",
    submittedAt,
    stage: index === 0 ? "interview" : index === 1 ? "rejected" : "applied",
    stageAt: new Date(Date.parse(submittedAt) + 86_400_000).toISOString(),
  })));
  // Preserve the interview milestone without leaving an active conversation
  // in the database shared with pipeline.spec.ts.
  setApplicationStage(applications[0]!.gigKey, "withdrawn", { source: "import" });

  // Two distinct postings count even if a second platform records the same prompt.
  const prompt = "Do you hold a professional licence?";
  const questionIds = new Set<number>();
  const raise = (question: string, index: number, platform = "lever") => {
    const { item } = raiseNeedsAnswer({ question, kind: "text", gigKey: applications[index]!.gigKey, platform });
    questionIds.add(item.id);
    return item;
  };
  const licence = raise(prompt, 0);
  raise(prompt, 0, "ashby");
  raise(prompt, 1);
  raise(prompt, 2);
  for (const question of [
    "How many years of SQL experience do you have?", "Can you relocate?",
    "Are you authorized to work here?", "Can you travel?", "When can you start?",
  ]) {
    raise(question, 0);
    raise(question, 1);
  }
  raise("May we contact a reference?", 0);
  // Closed questions remain in blocker history and stay out of the Apply inbox.
  resolveNeedsAnswer(licence.id, { answerTopic: "licence" });
  questionIds.delete(licence.id);
  for (const id of questionIds) dismissNeedsAnswer(id);
  closeDb();

  await page.goto("/metrics");
  const panel = page.getByRole("region", { name: "Application positioning" });
  const [families, blockers] = [panel.locator(":scope > ol").first(), panel.locator(":scope > ol").last()];
  const leaders = families.locator(":scope > li");
  await expect(leaders).toHaveCount(3);
  await expect(leaders.first()).toContainText("100%");
  await expect(families).toContainText("Executive leadership");
  await expect(families).toContainText("Engineering");
  const executiveFamily = leaders.filter({ hasText: "Executive leadership" });
  await executiveFamily.locator("summary").click();
  await expect(executiveFamily.getByRole("link", { name: "Chief Technology Officer" })).toBeVisible();
  const executiveInterviews = panel.getByRole("table", { name: "By seniority" })
    .getByRole("row", { name: /Executive/ }).getByRole("cell").last();
  await expect(executiveInterviews).toHaveText(/^1 /);
  await expect(panel.getByRole("table", { name: "By role family" })).toBeVisible();
  await expect(panel.getByRole("table", { name: "By pay band" })).toBeVisible();

  const blockerRows = blockers.locator(":scope > li");
  await expect(blockerRows).toHaveCount(5);
  await expect(blockerRows.first()).toContainText(prompt);
  await expect(blockerRows.first()).toContainText("Check which credential");
  await blockerRows.first().getByText("3 applications", { exact: true }).click();
  await expect(blockerRows.first().getByRole("link")).toHaveCount(3);
  await expect(panel.getByText("May we contact a reference?")).toHaveCount(0);

  await page.getByRole("tab", { name: "Last 7 days" }).click();
  await expect(executiveInterviews.filter({ hasText: /^1 / })).toHaveCount(0);
  await expect(panel.getByText(prompt)).toBeVisible();
});
